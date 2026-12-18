/**
 * Honest data health check aggregating source discovery, omitted/in-flight/unreadable sessions,
 * post-install vs historical hook coverage & permissions, model attribution & disk-verified
 * calibration sync, and cache/ledger health.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCalibrationPath, resolvePluginDataDir, resolveUsageCachePath } from './paths.mjs';
import { inspectTimingsPermissions } from './storage.mjs';

const HIGH_INFERRED_WARN_PERCENT = 30;
const LOW_POST_INSTALL_HOOK_COVERAGE_PERCENT = 80;

export function computeDataHealth({
  env = process.env,
  rollup,
  prefs = null,
  migrationResult = null,
  nowMs = Date.now(),
} = {}) {
  const sources = Array.isArray(rollup?.sources) ? rollup.sources : [];
  const diag = rollup?.diagnostics || {};
  const pluginDataDir = resolvePluginDataDir(env);
  const timingsDir = join(pluginDataDir, 'timings');
  const timingPerms = inspectTimingsPermissions(timingsDir);
  const cachePath = resolveUsageCachePath(env);
  const calPath = resolveCalibrationPath(env);
  const cacheFileExists = existsSync(cachePath);
  const calFileExists = existsSync(calPath);

  const excludedSessions = sources.reduce((acc, s) => acc + (s.excludedConversations || 0), 0);
  const unreadableTranscripts = diag.unreadableTranscripts || 0;
  const inFlightTranscripts = diag.inFlightTranscripts || 0;

  const totalUser = diag.totalUserConversations || 0;
  const coveredUser = diag.hookCoveredUserConversations || 0;
  const coveragePercent = totalUser > 0 ? Number(((coveredUser / totalUser) * 100).toFixed(1)) : 0;

  const postInstallUser = diag.postInstallUserConversations || 0;
  const postInstallCovered = diag.postInstallCoveredConversations || 0;
  const postInstallCoveragePercent = postInstallUser > 0
    ? Number(((postInstallCovered / postInstallUser) * 100).toFixed(1))
    : null;

  const totalSteps = diag.totalSteps || 0;
  const explicitSteps = diag.explicitSteps || 0;
  const inferredSteps = diag.inferredSteps || 0;
  const unknownSteps = diag.unknownSteps || 0;
  const inferredPercent = totalSteps > 0 ? Number(((inferredSteps / totalSteps) * 100).toFixed(1)) : 0;
  const unknownPercent = totalSteps > 0 ? Number(((unknownSteps / totalSteps) * 100).toFixed(1)) : 0;

  const cal = rollup?.calibration || {};
  const calKeys = new Set([
    ...Object.keys(cal.learnedCompactionByModelKey || {}),
    ...Object.keys(cal.learnedFloorByModelKey || {}),
  ]);
  const calibrationSynced = Boolean(diag.calibrationSynced && calFileExists && !diag.calibrationWriteFailed);
  const cacheWriteFailed = Boolean(diag.cacheWriteFailed || (!cacheFileExists && (diag.cachedEntries || 0) > 0));

  let hookStatus = 'healthy';
  if (timingPerms.total === 0) {
    hookStatus = totalUser > 0 ? 'inactive' : 'healthy';
  } else if (timingPerms.insecure > 0) {
    hookStatus = 'warning';
  } else if (postInstallUser >= 3 && postInstallCoveragePercent !== null && postInstallCoveragePercent < LOW_POST_INSTALL_HOOK_COVERAGE_PERCENT) {
    hookStatus = 'attention';
  }

  const issues = [];
  if (excludedSessions > 0) {
    const disabledSurfaces = sources.filter((s) => s.excludedConversations > 0).map((s) => s.surface);
    issues.push({
      code: 'surface_excluded',
      severity: 'info',
      params: { count: excludedSessions, surfaces: disabledSurfaces.join(', ') },
    });
  }
  if (unreadableTranscripts > 0) {
    issues.push({
      code: 'unreadable_transcripts',
      severity: 'warn',
      params: { count: unreadableTranscripts },
    });
  }
  if (inFlightTranscripts > 0) {
    issues.push({
      code: 'in_flight_transcripts',
      severity: 'info',
      params: { count: inFlightTranscripts },
    });
  }
  if (hookStatus === 'inactive') {
    issues.push({ code: 'hooks_inactive', severity: 'warn', params: {} });
  } else if (hookStatus === 'attention') {
    issues.push({
      code: 'hooks_low_coverage',
      severity: 'info',
      params: { covered: postInstallCovered, total: postInstallUser, pct: postInstallCoveragePercent },
    });
  }
  if (timingPerms.insecure > 0) {
    issues.push({
      code: 'timing_permissions',
      severity: 'warn',
      params: { count: timingPerms.insecure },
    });
  }
  if (totalSteps >= 10 && (inferredPercent + unknownPercent) >= HIGH_INFERRED_WARN_PERCENT) {
    issues.push({
      code: 'high_inferred_ratio',
      severity: 'info',
      params: { pct: Number((inferredPercent + unknownPercent).toFixed(1)) },
    });
  }
  if (cacheWriteFailed) {
    issues.push({ code: 'cache_write_failed', severity: 'warn', params: {} });
  } else if (diag.cacheStatus === 'corrupt') {
    issues.push({ code: 'cache_corrupt', severity: 'warn', params: {} });
  } else if (diag.cacheStatus === 'upgraded') {
    issues.push({ code: 'cache_upgraded', severity: 'info', params: { version: diag.cacheVersion || 10 } });
  }
  if (!calibrationSynced && (diag.cachedEntries || 0) > 0) {
    issues.push({ code: 'calibration_unsynced', severity: 'warn', params: {} });
  }

  let overall = 'healthy';
  if (issues.some((i) => i.severity === 'warn')) overall = 'warning';
  else if (issues.length > 0) overall = 'attention';

  return {
    overall,
    checkedAtMs: nowMs,
    sources,
    enabledSurfaces: prefs?.enabledSurfaces ?? { desktop: true, ide: true, cli: true },
    hooks: {
      status: hookStatus,
      active: timingPerms.total > 0,
      timingFiles: timingPerms.total,
      coveredUserConversations: coveredUser,
      totalUserConversations: totalUser,
      coveragePercent,
      firstHookEventAtMs: diag.firstHookEventAtMs ?? null,
      postInstallUserConversations: postInstallUser,
      postInstallCoveredConversations: postInstallCovered,
      postInstallCoveragePercent,
      latestEventAtMs: timingPerms.latestMtimeMs || null,
      insecurePermissionFiles: timingPerms.insecure,
      migratedPermissionFiles: migrationResult?.hardened ?? 0,
    },
    modelAttribution: {
      totalSteps,
      explicitSteps,
      inferredSteps,
      unknownSteps,
      inferredPercent,
      unknownPercent,
      calibrationModels: calKeys.size,
      calibrationFileExists: calFileExists,
      calibrationSynced,
    },
    cache: {
      version: diag.cacheVersion || 10,
      status: cacheWriteFailed ? 'write-failed' : (diag.cacheStatus || 'missing'),
      fileExists: cacheFileExists,
      writeFailed: cacheWriteFailed,
      sizeBytes: cacheFileExists ? (diag.cacheSizeBytes || 0) : 0,
      cachedEntries: diag.cachedEntries || 0,
      ledgerEntries: diag.ledgerEntries || 0,
    },
    omitted: {
      excludedSessions,
      unreadableTranscripts,
      inFlightTranscripts,
    },
    issues,
  };
}
