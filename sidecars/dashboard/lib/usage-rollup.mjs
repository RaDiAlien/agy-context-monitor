import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { extractMeasuredStepPerf } from './metrics.mjs';
import {
  cleanModelName,
  estimateTokenCost,
  inferModelAtTime,
  isInternalWorkerModel,
  isValidPresetId,
  prettifyModelId,
  resolveContextCapacity,
  resolveModelKey,
  resolveSubagentModelAlias,
} from './models.mjs';
import {
  inspectAppDataRoots,
  isValidConversationId,
  PLUGIN_ID,
  resolveAllAppDataRoots,
  resolveCalibrationPath,
  resolvePluginDataDir,
  resolveUsageCachePath,
  VALID_SURFACES,
} from './paths.mjs';
import { readConversationHeader, readConversationTranscript, readHookTimings } from './transcript.mjs';
import { writePrivateJson } from './storage.mjs';

export const CACHE_VERSION = 10;
export const CALIBRATION_VERSION = 1;
export const AGENT_MODEL_LABEL = '__agents__';
export const UNKNOWN_MODEL_LABEL = 'Unknown';
const UTC8_OFFSET_MS = 8 * 3600 * 1000;
const DAYS_WINDOW = 30;
const HEATMAP_DAYS = 26 * 7;
export const VALID_RANGE_DAYS = Object.freeze([1, 7, 14, 30, 90]);
const MAX_RANGE_SESSIONS = 100;
const DAY_MS = 24 * 3600 * 1000;
const MAX_LEDGER_ENTRIES = 5000;
const LEDGER_PREFIX = 'archived:';
const MAX_BASE_ROLLUP_CACHE = 8;
const IN_FLIGHT_WINDOW_MS = 5_000;

const baseRollupCache = new Map();

function normalizeEnabledSurfaces(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    desktop: src.desktop !== false,
    ide: src.ide !== false,
    cli: src.cli !== false,
  };
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number.isFinite(raw.inputTokens) ? Math.max(0, Math.trunc(raw.inputTokens)) : 0;
  const cacheReadTokens = Number.isFinite(raw.cacheReadTokens) ? Math.max(0, Math.trunc(raw.cacheReadTokens)) : 0;
  const outputTokens = Number.isFinite(raw.outputTokens) ? Math.max(0, Math.trunc(raw.outputTokens)) : 0;
  const steps = Number.isFinite(raw.steps) ? Math.max(0, Math.trunc(raw.steps)) : 0;
  return { inputTokens, cacheReadTokens, outputTokens, steps };
}

function sanitizeBucketMap(raw, keyRe) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!keyRe.test(k)) continue;
    const b = sanitizeBucket(v);
    if (b) out[k] = b;
  }
  return out;
}

function sanitizeNestedModelBucketMap(raw, keyRe) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, byModel] of Object.entries(raw)) {
    if (!keyRe.test(k) || !byModel || typeof byModel !== 'object') continue;
    const modOut = Object.create(null);
    let any = false;
    for (const [rawModel, bucket] of Object.entries(byModel)) {
      const label = rawModel === UNKNOWN_MODEL_LABEL || rawModel === AGENT_MODEL_LABEL
        ? rawModel
        : cleanModelName(rawModel);
      if (!label) continue;
      const b = sanitizeBucket(bucket);
      if (b) {
        modOut[label] = b;
        any = true;
      }
    }
    if (any) out[k] = modOut;
  }
  return out;
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const SURFACE_SET = new Set(VALID_SURFACES);

/** Token buckets only (no titles, no text) of a conversation whose transcript was deleted. */
function toLedgerEntry(summary, nowMs) {
  return {
    kind: summary.kind === 'agent' ? 'agent' : 'user',
    model: summary.model ?? UNKNOWN_MODEL_LABEL,
    surface: SURFACE_SET.has(summary.surface) ? summary.surface : 'desktop',
    updatedAtMs: summary.updatedAtMs || 0,
    archivedAtMs: nowMs,
    dailyBuckets: summary.dailyBuckets || {},
    dailyModelBuckets: summary.dailyModelBuckets || {},
    hourlyBuckets: summary.hourlyBuckets || {},
    hourlyModelBuckets: summary.hourlyModelBuckets || {},
  };
}

function sanitizeMigratedLedger(rawLedger) {
  if (!rawLedger || typeof rawLedger !== 'object') return undefined;
  const out = {};
  let count = 0;
  for (const [id, entry] of Object.entries(rawLedger)) {
    if (!isValidConversationId(id) || !entry || typeof entry !== 'object') continue;
    const model = entry.model === AGENT_MODEL_LABEL
      ? AGENT_MODEL_LABEL
      : (cleanModelName(entry.model) ?? UNKNOWN_MODEL_LABEL);
    out[id] = {
      kind: entry.kind === 'agent' ? 'agent' : 'user',
      model,
      surface: SURFACE_SET.has(entry.surface) ? entry.surface : 'desktop',
      updatedAtMs: Number.isFinite(entry.updatedAtMs) ? entry.updatedAtMs : 0,
      archivedAtMs: Number.isFinite(entry.archivedAtMs) ? entry.archivedAtMs : 0,
      dailyBuckets: sanitizeBucketMap(entry.dailyBuckets, DATE_KEY_RE),
      dailyModelBuckets: sanitizeNestedModelBucketMap(entry.dailyModelBuckets, DATE_KEY_RE),
      hourlyBuckets: sanitizeBucketMap(entry.hourlyBuckets, HOUR_KEY_RE),
      hourlyModelBuckets: sanitizeNestedModelBucketMap(entry.hourlyModelBuckets, HOUR_KEY_RE),
    };
    count++;
    if (count >= MAX_LEDGER_ENTRIES) break;
  }
  return count > 0 ? out : undefined;
}

function trimLedger(ledger) {
  const ids = Object.keys(ledger);
  if (ids.length <= MAX_LEDGER_ENTRIES) return;
  ids.sort((a, b) => (ledger[a].updatedAtMs || 0) - (ledger[b].updatedAtMs || 0));
  for (const id of ids.slice(0, ids.length - MAX_LEDGER_ENTRIES)) delete ledger[id];
}

function roundUsd(value) {
  return Number((Number(value) || 0).toFixed(4));
}

function quantileFromHistogram(countsMap, p) {
  const entries = [...countsMap.entries()].sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((acc, [, c]) => acc + c, 0);
  if (total === 0) return null;
  if (total === 1) return entries[0][0];
  const pos = (total - 1) * p;
  const loIdx = Math.floor(pos);
  const hiIdx = Math.ceil(pos);
  const valueAt = (targetIdx) => {
    let seen = 0;
    for (const [val, count] of entries) {
      seen += count;
      if (targetIdx < seen) return val;
    }
    return entries[entries.length - 1][0];
  };
  const loVal = valueAt(loIdx);
  const hiVal = valueAt(hiIdx);
  if (loIdx === hiIdx) return loVal;
  return loVal + (hiVal - loVal) * (pos - loIdx);
}

/**
 * Format epoch ms into UTC+8 `YYYY-MM-DD` date key deterministically regardless of host timezone.
 */
export function toUtc8DateKey(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC+8 `YYYY-MM-DDTHH` hour key. */
export function toUtc8HourKey(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 13);
}

function createEmptyBucket() {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    steps: 0,
  };
}

/**
 * Resolve the display model for a user conversation:
 * 1. Explicit transcript `Model Selection` switches / per-step `model`
 * 2. Hook timing `model` (excluding internal worker IDs)
 * 3. Global selection timeline at conversation start
 */
function resolveUserConversationModel(summary, timingMeta, timeline) {
  if (summary.model && summary.model !== UNKNOWN_MODEL_LABEL) {
    return { model: summary.model, inferred: false, source: 'transcript' };
  }
  if (timingMeta?.hookModel) {
    return { model: timingMeta.hookModel, inferred: false, source: 'hook' };
  }
  const inferred = inferModelAtTime(timeline, summary.firstStepMs || summary.updatedAtMs);
  return inferred
    ? { model: inferred, inferred: true, source: 'inferred' }
    : { model: UNKNOWN_MODEL_LABEL, inferred: false, source: null };
}

function summarizeTranscriptForCache(parsed, surface = 'desktop', timings = null) {
  const dailyBuckets = Object.create(null);
  const dailyModelBuckets = Object.create(null);
  const modelBuckets = Object.create(null);
  const hourlyBuckets = Object.create(null);
  const hourlyModelBuckets = Object.create(null);
  const dailyModelPerf = Object.create(null);
  const peakFootprintByModelKey = Object.create(null);
  let latestContextUsed = 0;
  let lastModel = null;
  let updatedAtMs = parsed.mtimeMs || 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let stepCount = 0;
  let firstStepMs = 0;

  for (const step of parsed.steps) {
    if (step.createdAtMs > updatedAtMs) {
      updatedAtMs = step.createdAtMs;
    }
    if (step.createdAtMs > 0 && (firstStepMs === 0 || step.createdAtMs < firstStepMs)) {
      firstStepMs = step.createdAtMs;
    }
    if (step.type === 'CHECKPOINT') {
      if (step.outputTokens > 0) {
        latestContextUsed = step.outputTokens;
      }
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;

    const stepFootprint = step.inputTokens + step.cacheReadTokens + step.outputTokens;
    if (stepFootprint > 0) {
      latestContextUsed = stepFootprint;
    }

    const modelLabel = cleanModelName(step.inferredModel) ?? UNKNOWN_MODEL_LABEL;
    if (modelLabel !== UNKNOWN_MODEL_LABEL) {
      lastModel = modelLabel;
      const peakKey = resolveModelKey(modelLabel);
      if (peakKey !== 'unknown' && stepFootprint > (peakFootprintByModelKey[peakKey] || 0)) {
        peakFootprintByModelKey[peakKey] = stepFootprint;
      }
    }

    const stepTs = step.createdAtMs || parsed.mtimeMs;
    const hourKey = toUtc8HourKey(stepTs);
    if (hourKey) {
      const hour = hourlyBuckets[hourKey] ?? (hourlyBuckets[hourKey] = createEmptyBucket());
      hour.inputTokens += step.inputTokens;
      hour.cacheReadTokens += step.cacheReadTokens;
      hour.outputTokens += step.outputTokens;
      hour.steps += 1;

      const byHourMod = hourlyModelBuckets[hourKey] ?? (hourlyModelBuckets[hourKey] = Object.create(null));
      const hourMod = byHourMod[modelLabel] ?? (byHourMod[modelLabel] = createEmptyBucket());
      hourMod.inputTokens += step.inputTokens;
      hourMod.cacheReadTokens += step.cacheReadTokens;
      hourMod.outputTokens += step.outputTokens;
      hourMod.steps += 1;
    }

    totalInput += step.inputTokens;
    totalCacheRead += step.cacheReadTokens;
    totalOutput += step.outputTokens;
    stepCount++;

    const dateKey = toUtc8DateKey(stepTs);
    if (dateKey) {
      const day = dailyBuckets[dateKey] ?? (dailyBuckets[dateKey] = createEmptyBucket());
      day.inputTokens += step.inputTokens;
      day.cacheReadTokens += step.cacheReadTokens;
      day.outputTokens += step.outputTokens;
      day.steps += 1;

      const byMod = dailyModelBuckets[dateKey] ?? (dailyModelBuckets[dateKey] = Object.create(null));
      const dayMod = byMod[modelLabel] ?? (byMod[modelLabel] = createEmptyBucket());
      dayMod.inputTokens += step.inputTokens;
      dayMod.cacheReadTokens += step.cacheReadTokens;
      dayMod.outputTokens += step.outputTokens;
      dayMod.steps += 1;
    }

    const mod = modelBuckets[modelLabel] ?? (modelBuckets[modelLabel] = createEmptyBucket());
    mod.inputTokens += step.inputTokens;
    mod.cacheReadTokens += step.cacheReadTokens;
    mod.outputTokens += step.outputTokens;
    mod.steps += 1;
  }

  // Extract compact, unbiased latency histogram (`durationCounts` at 0.01s resolution) & TPS totals.
  const perfSamples = extractMeasuredStepPerf(parsed, timings);
  for (const s of perfSamples) {
    const dateKey = toUtc8DateKey(s.createdAtMs || parsed.mtimeMs);
    if (!dateKey) continue;
    const modelLabel = cleanModelName(s.model) ?? UNKNOWN_MODEL_LABEL;
    const byMod = dailyModelPerf[dateKey] ?? (dailyModelPerf[dateKey] = Object.create(null));
    const bucket = byMod[modelLabel] ?? (byMod[modelLabel] = {
      measuredSteps: 0,
      outputTokens: 0,
      elapsedSec: 0,
      durationCounts: Object.create(null),
    });
    bucket.measuredSteps += 1;
    bucket.outputTokens += s.outputTokens;
    bucket.elapsedSec = Number((bucket.elapsedSec + s.elapsedSec).toFixed(2));
    const durKey = String(Number(s.elapsedSec.toFixed(2)));
    bucket.durationCounts[durKey] = (bucket.durationCounts[durKey] || 0) + 1;
  }

  const checkpointPeaksByModel = Object.create(null);
  let autoCompactions = 0;
  let manualCompactions = 0;
  for (const cp of parsed.checkpoints ?? []) {
    if (cp.manual) {
      manualCompactions++;
      continue;
    }
    autoCompactions++;
    if (cp.triggerTokens >= 64_000) {
      const key = resolveModelKey(cp.model);
      checkpointPeaksByModel[key] = Math.max(checkpointPeaksByModel[key] || 0, cp.triggerTokens);
    }
  }

  const modelTimeline = (parsed.transitions ?? [])
    .filter((tr) => tr.toModel && tr.createdAtMs > 0)
    .map((tr) => ({ ts: tr.createdAtMs, fromModel: tr.fromModel ?? null, toModel: tr.toModel }));

  return {
    mtimeMs: parsed.mtimeMs,
    size: parsed.size,
    timingsMtimeMs: timings?.mtimeMs ?? 0,
    surface,
    kind: parsed.kind === 'agent' ? 'agent' : 'user',
    parentId: parsed.parentId ?? null,
    firstStepMs,
    updatedAtMs,
    model: lastModel ?? UNKNOWN_MODEL_LABEL,
    latestContextUsed,
    inputTokens: totalInput,
    cacheReadTokens: totalCacheRead,
    outputTokens: totalOutput,
    stepCount,
    dailyBuckets,
    dailyModelBuckets,
    modelBuckets,
    hourlyBuckets,
    hourlyModelBuckets,
    dailyModelPerf,
    peakFootprintByModelKey,
    checkpointPeaksByModel,
    autoCompactions,
    manualCompactions,
    modelTimeline,
    spawnedAgents: (parsed.spawnedAgents ?? []).map((sp) => ({
      childId: sp.childId,
      via: sp.via,
      model: sp.model ?? null,
      modelSpec: sp.modelSpec ?? null,
      parentStepModel: sp.parentStepModel ?? null,
      ts: sp.ts || 0,
    })),
  };
}

function buildCalibrationFromFiles(files, activeIds = null) {
  const learnedCompactionByModelKey = Object.create(null);
  const learnedFloorByModelKey = Object.create(null);
  const modelTimeline = [];
  const ids = activeIds ?? Object.keys(files || {});

  for (const convId of ids) {
    const summary = files?.[convId];
    if (!summary) continue;
    for (const [modelKey, peakTokens] of Object.entries(summary.checkpointPeaksByModel || {})) {
      if (modelKey === 'unknown' || !Number.isFinite(peakTokens) || peakTokens < 64_000) continue;
      learnedCompactionByModelKey[modelKey] = Math.max(learnedCompactionByModelKey[modelKey] || 0, peakTokens);
    }
    for (const [modelKey, peakTokens] of Object.entries(summary.peakFootprintByModelKey || {})) {
      if (modelKey === 'unknown' || !Number.isFinite(peakTokens) || peakTokens < 64_000) continue;
      learnedFloorByModelKey[modelKey] = Math.max(learnedFloorByModelKey[modelKey] || 0, peakTokens);
    }
    for (const entry of summary.modelTimeline || []) {
      if (entry && Number.isFinite(entry.ts) && entry.toModel) {
        modelTimeline.push({ ts: entry.ts, fromModel: entry.fromModel ?? null, toModel: entry.toModel });
      }
    }
  }
  modelTimeline.sort((a, b) => a.ts - b.ts);
  const latestGlobalModel = modelTimeline[modelTimeline.length - 1]?.toModel ?? null;

  return {
    learnedCompactionByModelKey: { ...learnedCompactionByModelKey },
    learnedFloorByModelKey: { ...learnedFloorByModelKey },
    latestGlobalModel,
    modelTimeline,
  };
}

function loadUsageCache(cachePath) {
  if (!existsSync(cachePath)) {
    return {
      cache: { version: CACHE_VERSION, files: {} },
      needsRewrite: false,
      status: 'missing',
      sizeBytes: 0,
      mtimeMs: 0,
    };
  }
  let stats;
  try {
    stats = statSync(cachePath);
  } catch {
    return {
      cache: { version: CACHE_VERSION, files: {} },
      needsRewrite: true,
      status: 'corrupt',
      sizeBytes: 0,
      mtimeMs: 0,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed?.version === CACHE_VERSION && parsed.files && typeof parsed.files === 'object') {
      return {
        cache: parsed,
        needsRewrite: false,
        status: 'ok',
        sizeBytes: stats.size,
        mtimeMs: stats.mtimeMs,
      };
    }
    // Upgrade from v7/v8/v9 preserves sanitized numeric ledger buckets while rebuilding file summaries.
    if (parsed?.version === 7 || parsed?.version === 8 || parsed?.version === 9) {
      const migratedLedger = sanitizeMigratedLedger(parsed.ledger);
      const cache = migratedLedger
        ? { version: CACHE_VERSION, files: {}, ledger: migratedLedger }
        : { version: CACHE_VERSION, files: {} };
      return {
        cache,
        needsRewrite: true,
        status: 'upgraded',
        sizeBytes: stats.size,
        mtimeMs: stats.mtimeMs,
      };
    }
    return {
      cache: { version: CACHE_VERSION, files: {} },
      needsRewrite: true,
      status: 'upgraded',
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  } catch {
    return {
      cache: { version: CACHE_VERSION, files: {} },
      needsRewrite: true,
      status: 'corrupt',
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  }
}

function saveJsonAtomic(filePath, obj) {
  try {
    writePrivateJson(filePath, obj);
    return true;
  } catch {
    return false;
  }
}

function loadCalibrationFile(calPath) {
  if (!existsSync(calPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(calPath, 'utf8'));
    if (
      parsed?.version === CALIBRATION_VERSION &&
      parsed.learnedCompactionByModelKey &&
      parsed.learnedFloorByModelKey
    ) {
      return {
        version: CALIBRATION_VERSION,
        learnedCompactionByModelKey: parsed.learnedCompactionByModelKey,
        learnedFloorByModelKey: parsed.learnedFloorByModelKey,
        latestGlobalModel: parsed.latestGlobalModel ?? null,
        modelTimeline: Array.isArray(parsed.modelTimeline) ? parsed.modelTimeline : [],
        today: parsed.today && typeof parsed.today === 'object' ? parsed.today : null,
        budgetAlerted: parsed.budgetAlerted && typeof parsed.budgetAlerted === 'object' ? parsed.budgetAlerted : null,
      };
    }
  } catch {
    // Ignore corrupt calibration file; rebuilt automatically.
  }
  return null;
}

function calibrationPayloadEquals(a, b) {
  if (!a || !b) return false;
  return JSON.stringify({
    learnedCompactionByModelKey: a.learnedCompactionByModelKey,
    learnedFloorByModelKey: a.learnedFloorByModelKey,
    latestGlobalModel: a.latestGlobalModel,
    modelTimeline: a.modelTimeline,
    today: a.today ?? null,
  }) === JSON.stringify({
    learnedCompactionByModelKey: b.learnedCompactionByModelKey,
    learnedFloorByModelKey: b.learnedFloorByModelKey,
    latestGlobalModel: b.latestGlobalModel,
    modelTimeline: b.modelTimeline,
    today: b.today ?? null,
  });
}

/**
 * O(1) read of the dedicated tiny `calibration.json` shared between Dashboard and lifecycle Hooks.
 * Falls back to `usage-cache.json` or a one-time rollup build only if `calibration.json` is absent.
 */
export function readCachedCalibration(env = process.env, { fallbackBuild = false } = {}) {
  const calPath = resolveCalibrationPath(env);
  const direct = loadCalibrationFile(calPath);
  if (direct) return direct;

  // Migrate from existing usage-cache.json if present without scanning transcripts.
  const cachePath = resolveUsageCachePath(env);
  const loaded = loadUsageCache(cachePath);
  if (loaded.status === 'ok') {
    const derived = loaded.cache?.calibration?.learnedCompactionByModelKey
      ? loaded.cache.calibration
      : buildCalibrationFromFiles(loaded.cache.files);
    const payload = { version: CALIBRATION_VERSION, ...derived, today: null, budgetAlerted: null };
    saveJsonAtomic(calPath, payload);
    return payload;
  }

  if (fallbackBuild) {
    try {
      const rollup = computeUsageRollup({ env, persistCache: true, withHeaders: false });
      return loadCalibrationFile(calPath) ?? { version: CALIBRATION_VERSION, ...rollup.calibration, today: null, budgetAlerted: null };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Update `calibration.json` in place if a live hook transcript raises any model's learned floor
 * or compaction ceiling. Accepts the already-loaded `existingCalibration` to avoid a second read.
 */
export function recordObservedCalibration(env = process.env, parsedTranscript = null, existingCalibration = undefined) {
  if (!parsedTranscript?.exists) return existingCalibration ?? null;
  const calPath = resolveCalibrationPath(env);
  const current = existingCalibration !== undefined ? existingCalibration : loadCalibrationFile(calPath);
  if (!current) return null;

  const next = {
    version: CALIBRATION_VERSION,
    learnedCompactionByModelKey: { ...(current.learnedCompactionByModelKey || {}) },
    learnedFloorByModelKey: { ...(current.learnedFloorByModelKey || {}) },
    latestGlobalModel: current.latestGlobalModel ?? null,
    modelTimeline: Array.isArray(current.modelTimeline) ? [...current.modelTimeline] : [],
    today: current.today ?? null,
    budgetAlerted: current.budgetAlerted ?? null,
  };

  let changed = false;
  for (const step of parsedTranscript.steps || []) {
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const modelLabel = cleanModelName(step.inferredModel);
    if (!modelLabel) continue;
    const peakKey = resolveModelKey(modelLabel);
    const footprint = (step.inputTokens || 0) + (step.cacheReadTokens || 0) + (step.outputTokens || 0);
    if (peakKey !== 'unknown' && footprint >= 64_000 && footprint > (next.learnedFloorByModelKey[peakKey] || 0)) {
      next.learnedFloorByModelKey[peakKey] = footprint;
      changed = true;
    }
  }
  for (const cp of parsedTranscript.checkpoints || []) {
    if (cp.manual || !Number.isFinite(cp.triggerTokens) || cp.triggerTokens < 64_000) continue;
    const key = resolveModelKey(cp.model);
    if (key !== 'unknown' && cp.triggerTokens > (next.learnedCompactionByModelKey[key] || 0)) {
      next.learnedCompactionByModelKey[key] = cp.triggerTokens;
      changed = true;
    }
  }

  if (changed) {
    saveJsonAtomic(calPath, next);
  }
  return next;
}

/**
 * Record today's daily-budget alert level (`'warning' | 'exceeded'`) in `calibration.json` so
 * hooks notify at most once per level per UTC+8 day across all conversations.
 */
export function recordDailyBudgetAlert(env = process.env, dateKey, level, existingCalibration = undefined) {
  if (!dateKey || !level) return false;
  const calPath = resolveCalibrationPath(env);
  const current = existingCalibration !== undefined ? existingCalibration : loadCalibrationFile(calPath);
  const next = {
    version: CALIBRATION_VERSION,
    learnedCompactionByModelKey: { ...(current?.learnedCompactionByModelKey || {}) },
    learnedFloorByModelKey: { ...(current?.learnedFloorByModelKey || {}) },
    latestGlobalModel: current?.latestGlobalModel ?? null,
    modelTimeline: Array.isArray(current?.modelTimeline) ? [...current.modelTimeline] : [],
    today: current?.today ?? null,
    budgetAlerted: { dateKey, level },
  };
  return saveJsonAtomic(calPath, next);
}

/**
 * Compute a single parsed transcript's UTC+8 today (`todayKey`) fresh tokens & estimated USD cost
 * so hooks can evaluate live daily budgets without waiting for a dashboard refresh.
 */
export function computeTranscriptTodayUsage(parsed, todayKey, fallbackModelName = null) {
  let freshTokens = 0;
  let costUsd = 0;
  if (!parsed?.exists || !todayKey) return { freshTokens: 0, costUsd: 0 };
  for (const step of parsed.steps || []) {
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const stepTs = step.createdAtMs || parsed.mtimeMs;
    if (toUtc8DateKey(stepTs) !== todayKey) continue;
    freshTokens += (step.inputTokens || 0) + (step.outputTokens || 0);
    const modelName = cleanModelName(step.inferredModel) ?? cleanModelName(fallbackModelName) ?? UNKNOWN_MODEL_LABEL;
    costUsd += estimateTokenCost(modelName, {
      uncachedInputTokens: step.inputTokens || 0,
      cacheReadTokens: step.cacheReadTokens || 0,
      outputTokens: step.outputTokens || 0,
    }).estimatedCostUsd;
  }
  return { freshTokens, costUsd: roundUsd(costUsd) };
}

/**
 * Compute daily budget progress against Today's UTC+8 usage.
 */
export function computeDailyBudgetStatus(budgetPrefs, { todayCostUsd = 0, todayFreshTokens = 0 } = {}) {
  const enabled = Boolean(budgetPrefs?.enabled);
  const metric = budgetPrefs?.metric === 'freshTokens' ? 'freshTokens' : 'cost';
  const limit = Number(budgetPrefs?.limit) > 0 ? Number(budgetPrefs.limit) : 20;
  const warnPercent = Number.isFinite(budgetPrefs?.warnPercent) ? budgetPrefs.warnPercent : 80;
  const used = metric === 'freshTokens' ? Math.max(0, Math.round(todayFreshTokens || 0)) : roundUsd(todayCostUsd || 0);
  const percent = limit > 0 ? Number(((used / limit) * 100).toFixed(1)) : 0;
  const remaining = Math.max(0, metric === 'freshTokens' ? Math.round(limit - used) : roundUsd(limit - used));
  let status = 'ok';
  if (enabled) {
    if (percent >= 100) status = 'exceeded';
    else if (percent >= warnPercent) status = 'warning';
  }
  return { enabled, metric, limit, warnPercent, used, percent, remaining, status };
}

function buildLastNDates(days, nowMs) {
  const result = [];
  const todayUtc8Ms = nowMs + UTC8_OFFSET_MS;
  const dayMs = 24 * 3600 * 1000;
  for (let offset = days - 1; offset >= 0; offset--) {
    result.push(new Date(todayUtc8Ms - offset * dayMs).toISOString().slice(0, 10));
  }
  return result;
}

/**
 * Scan each unique `timings/` directory once per rollup instead of probing twice per conversation.
 */
function buildTimingsIndex(roots, env) {
  const dirs = [];
  const seenDirs = new Set();
  const addDir = (dir) => {
    if (!dir || seenDirs.has(dir) || !existsSync(dir)) return;
    seenDirs.add(dir);
    dirs.push(dir);
  };
  addDir(join(resolvePluginDataDir(env), 'timings'));
  for (const root of roots) {
    addDir(join(root.appDataDir, 'plugin_data', PLUGIN_ID, 'timings'));
  }

  const index = new Map();
  for (const dir of dirs) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const convId = name.slice(0, -6);
      if (!isValidConversationId(convId) || index.has(convId)) continue;
      const fullPath = join(dir, name);
      try {
        const stats = statSync(fullPath);
        if (!stats.isFile()) continue;
        index.set(convId, { path: fullPath, stats });
      } catch {
        // Ignore vanished files.
      }
    }
  }
  return index;
}

function extractTimingMetadata(timingEntry) {
  if (!timingEntry) {
    return { hasTimings: false, workspace: null, surface: null, hookModel: null, firstEventTs: null, parsed: null };
  }
  const parsed = readHookTimings(timingEntry.path);
  let hookModel = null;
  for (let i = (parsed.events?.length || 0) - 1; i >= 0; i--) {
    const raw = parsed.events[i]?.model;
    if (raw && !isInternalWorkerModel(raw)) {
      hookModel = prettifyModelId(raw);
      if (hookModel) break;
    }
  }
  return {
    hasTimings: Boolean(parsed.exists),
    workspace: parsed.workspace ?? null,
    surface: parsed.surface ?? null,
    hookModel,
    firstEventTs: parsed.firstEventTs ?? null,
    parsed,
  };
}

function overlayConversationTitles(conversations, discovered, hostTitles, withHeaders) {
  if (!withHeaders) return conversations;
  const titled = conversations.map((conv) => {
    const info = discovered.get(conv.conversationId);
    const header = info ? readConversationHeader(info.transcriptPath, info.stats) : { kind: conv.kind, title: null, parentId: null };
    const hostEntry = hostTitles?.get?.(conv.conversationId);
    const next = {
      ...conv,
      title: hostEntry?.title ?? header.title,
      titleSource: hostEntry ? hostEntry.source : (header.title ? 'transcript' : null),
      parentId: conv.parentId ?? header.parentId,
    };
    if (header.kind === 'agent') next.kind = 'agent';
    return next;
  });

  const byId = new Map(titled.map((c) => [c.conversationId, c]));
  for (const conv of titled) {
    if (conv.kind !== 'agent') continue;
    const root = conv.rootConversationId ? byId.get(conv.rootConversationId) : null;
    if (root) {
      conv.rootTitle = root.title ?? null;
    }
  }
  return titled;
}

function setBaseRollupCache(key, value) {
  if (baseRollupCache.has(key)) {
    baseRollupCache.delete(key);
  } else if (baseRollupCache.size >= MAX_BASE_ROLLUP_CACHE) {
    baseRollupCache.delete(baseRollupCache.keys().next().value);
  }
  baseRollupCache.set(key, value);
}

export function clearRollupCache() {
  baseRollupCache.clear();
}

/**
 * Compute incremental conversation list + UTC+8 30-day, per-model, per-workspace, model-perf,
 * and subagent tree usage rollup across all discovered Antigravity surfaces (`desktop`, `ide`, `cli`).
 */
export function computeUsageRollup({
  env = process.env,
  nowMs = Date.now(),
  persistCache = true,
  withHeaders = false,
  hostTitles = null,
  rangeDays = null,
  rangeOffset = 0,
  keepLedger = true,
  capacityOverrides = null,
  enabledSurfaces = null,
} = {}) {
  const surfaceFlags = normalizeEnabledSurfaces(enabledSurfaces);
  const inspectedRoots = inspectAppDataRoots(env);
  const roots = resolveAllAppDataRoots(env);
  const cachePath = resolveUsageCachePath(env);
  const calPath = resolveCalibrationPath(env);
  const loaded = loadUsageCache(cachePath);
  const cache = loaded.cache;
  let dirty = loaded.needsRewrite;

  const timingsIndex = buildTimingsIndex(roots, env);

  const unreadableBySurface = { desktop: 0, ide: 0, cli: 0 };
  const inFlightBySurface = { desktop: 0, ide: 0, cli: 0 };
  // Tracks EVERY conversation whose transcript file currently exists on disk (even if temporarily unreadable/in-flight).
  const existingTranscriptIds = new Set();
  const discovered = new Map();

  for (const root of roots) {
    const brainDir = join(root.appDataDir, 'brain');
    if (!existsSync(brainDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidConversationId(entry.name)) continue;
      const convId = entry.name;
      const transcriptPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(transcriptPath)) continue;
      existingTranscriptIds.add(convId);

      let stats;
      try {
        stats = statSync(transcriptPath);
      } catch {
        unreadableBySurface[root.surface] = (unreadableBySurface[root.surface] || 0) + 1;
        continue;
      }
      if (!stats.isFile()) {
        unreadableBySurface[root.surface] = (unreadableBySurface[root.surface] || 0) + 1;
        continue;
      }

      const prev = discovered.get(convId);
      if (!prev || stats.mtimeMs > prev.stats.mtimeMs) {
        discovered.set(convId, {
          convId,
          transcriptPath,
          surface: root.surface,
          appDataDir: root.appDataDir,
          stats,
        });
      }
    }
  }

  const activeIds = new Set();

  for (const [convId, info] of discovered.entries()) {
    const tInfo = timingsIndex.get(convId);
    const tMtimeMs = tInfo?.stats?.mtimeMs ?? 0;
    let summary = cache.files[convId];
    if (
      !summary ||
      summary.mtimeMs !== info.stats.mtimeMs ||
      summary.size !== info.stats.size ||
      summary.surface !== info.surface ||
      (summary.timingsMtimeMs ?? 0) !== tMtimeMs
    ) {
      const isRecentWrite = info.stats.size === 0 || (info.stats.mtimeMs >= nowMs - IN_FLIGHT_WINDOW_MS);
      // Zero-byte file (e.g. being truncated/rewritten): never overwrite a prior valid snapshot.
      if (info.stats.size === 0) {
        inFlightBySurface[info.surface] = (inFlightBySurface[info.surface] || 0) + 1;
        if (summary) activeIds.add(convId);
        continue;
      }
      let parsed;
      try {
        parsed = readConversationTranscript(info.transcriptPath);
      } catch {
        if (isRecentWrite) {
          inFlightBySurface[info.surface] = (inFlightBySurface[info.surface] || 0) + 1;
        } else {
          unreadableBySurface[info.surface] = (unreadableBySurface[info.surface] || 0) + 1;
        }
        // Keep any prior valid cached summary while the file is temporarily unreadable/in-flight.
        if (summary) activeIds.add(convId);
        continue;
      }
      if (!parsed.exists || parsed.steps.length === 0) {
        if (isRecentWrite) {
          inFlightBySurface[info.surface] = (inFlightBySurface[info.surface] || 0) + 1;
        } else {
          unreadableBySurface[info.surface] = (unreadableBySurface[info.surface] || 0) + 1;
        }
        if (summary) activeIds.add(convId);
        continue;
      }
      const timingsParsed = tInfo ? readHookTimings(tInfo.path) : null;
      summary = summarizeTranscriptForCache(parsed, info.surface, timingsParsed);
      cache.files[convId] = summary;
      dirty = true;
    }
    activeIds.add(convId);
  }

  if (!keepLedger && cache.ledger) {
    delete cache.ledger;
    dirty = true;
  }
  for (const oldId of Object.keys(cache.files)) {
    // Only archive a conversation if its transcript file is genuinely absent from disk (NOT merely unreadable/in-flight!).
    if (existingTranscriptIds.has(oldId)) {
      if (!activeIds.has(oldId)) activeIds.add(oldId);
      continue;
    }
    const gone = cache.files[oldId];
    if (keepLedger && gone && (gone.stepCount || 0) > 0) {
      cache.ledger = cache.ledger && typeof cache.ledger === 'object' ? cache.ledger : {};
      cache.ledger[oldId] = toLedgerEntry(gone, nowMs);
      trimLedger(cache.ledger);
    }
    delete cache.files[oldId];
    dirty = true;
  }
  if (cache.ledger) {
    for (const id of existingTranscriptIds) {
      if (cache.ledger[id]) {
        delete cache.ledger[id];
        dirty = true;
      }
    }
  }

  const calibration = buildCalibrationFromFiles(cache.files, activeIds);
  if (JSON.stringify(cache.calibration || null) !== JSON.stringify(calibration)) {
    cache.calibration = calibration;
    dirty = true;
  }

  let cacheSizeBytes = loaded.sizeBytes;
  let cacheWriteFailed = false;
  if (dirty && persistCache) {
    const saved = saveJsonAtomic(cachePath, cache);
    if (saved) {
      try {
        cacheSizeBytes = statSync(cachePath).size;
      } catch {
        // Non-fatal.
      }
    } else {
      cacheWriteFailed = true;
    }
  }

  const todayKey = toUtc8DateKey(nowMs);
  const overridesKey = capacityOverrides ? JSON.stringify(capacityOverrides) : '';
  const surfacesKey = `${surfaceFlags.desktop ? 1 : 0}${surfaceFlags.ide ? 1 : 0}${surfaceFlags.cli ? 1 : 0}`;
  const rootsKey = inspectedRoots
    .map((r) => `${r.surface}:${r.detected ? 1 : 0}:${unreadableBySurface[r.surface] || 0}:${inFlightBySurface[r.surface] || 0}`)
    .join('|');

  const sigParts = [
    todayKey,
    loaded.status,
    cacheWriteFailed ? '1' : '0',
    keepLedger ? '1' : '0',
    surfacesKey,
    overridesKey,
    rootsKey,
    String(Object.keys(cache.ledger || {}).length),
  ];
  const sortedActiveIds = [...activeIds].sort();
  for (const convId of sortedActiveIds) {
    const info = discovered.get(convId);
    const tInfo = timingsIndex.get(convId);
    sigParts.push(
      `${convId}:${info?.surface || cache.files[convId]?.surface || ''}:${info?.stats.mtimeMs ?? 0}:${info?.stats.size ?? 0}:${tInfo ? `${tInfo.stats.mtimeMs}:${tInfo.stats.size}` : ''}`
    );
  }
  const baseFingerprint = sigParts.join('\n');

  let base = baseRollupCache.get(cachePath);
  if (!base || base.fingerprint !== baseFingerprint) {
    const modelTimeline = calibration.modelTimeline;
    const learnedCompactionByModelKey = calibration.learnedCompactionByModelKey;
    const learnedFloorByModelKey = calibration.learnedFloorByModelKey;

    const conversations = [];
    const dateWindow = buildLastNDates(DAYS_WINDOW, nowMs);
    const dateSet = new Set(dateWindow);
    const dailyMap = new Map(
      dateWindow.map((date) => [
        date,
        {
          date,
          ...createEmptyBucket(),
          totalTokens: 0,
          freshTokens: 0,
          estimatedCostUsd: 0,
          fullCostWithoutCacheUsd: 0,
        },
      ])
    );
    const modelMap = new Map();
    const surfaceMap = new Map();

    const sourceStats = Object.fromEntries(
      inspectedRoots.map((r) => [
        r.surface,
        {
          surface: r.surface,
          detected: r.detected,
          enabled: surfaceFlags[r.surface] !== false,
          totalConversations: 0,
          includedConversations: 0,
          excludedConversations: 0,
          unreadableTranscripts: unreadableBySurface[r.surface] || 0,
          inFlightTranscripts: inFlightBySurface[r.surface] || 0,
          steps: 0,
          freshTokens: 0,
        },
      ])
    );

    let grandInput = 0;
    let grandCacheRead = 0;
    let grandOutput = 0;
    let grandSteps = 0;
    let grandCostUsd = 0;
    let grandFullCostUsd = 0;

    let hookCoveredUserConvs = 0;
    let totalUserConvs = 0;
    let firstHookEventAtMs = null;
    let explicitSteps = 0;
    let inferredSteps = 0;
    let unknownSteps = 0;

    const timingMetaById = new Map();
    const spawnIndex = new Map();
    for (const convId of activeIds) {
      const summary = cache.files[convId];
      if (!summary) continue;
      const tm = extractTimingMetadata(timingsIndex.get(convId));
      timingMetaById.set(convId, tm);
      if (tm.firstEventTs && (firstHookEventAtMs === null || tm.firstEventTs < firstHookEventAtMs)) {
        firstHookEventAtMs = tm.firstEventTs;
      }
      for (const sp of summary.spawnedAgents || []) {
        if (!sp?.childId) continue;
        const prev = spawnIndex.get(sp.childId);
        if (!prev || (sp.ts || 0) >= (prev.ts || 0)) {
          spawnIndex.set(sp.childId, { ...sp, parentConvId: convId });
        }
      }
    }
    // Also inspect any timing files belonging to deleted conversations for earliest hook timestamp.
    for (const [convId, tEntry] of timingsIndex.entries()) {
      if (timingMetaById.has(convId)) continue;
      const parsed = readHookTimings(tEntry.path);
      if (parsed.firstEventTs && (firstHookEventAtMs === null || parsed.firstEventTs < firstHookEventAtMs)) {
        firstHookEventAtMs = parsed.firstEventTs;
      }
    }

    const resolvedById = new Map();
    for (const convId of activeIds) {
      const summary = cache.files[convId];
      if (!summary || summary.kind === 'agent') continue;
      resolvedById.set(convId, resolveUserConversationModel(summary, timingMetaById.get(convId), modelTimeline));
    }

    for (let pass = 0; pass < 6; pass++) {
      let progressed = false;
      for (const convId of activeIds) {
        if (resolvedById.has(convId)) continue;
        const summary = cache.files[convId];
        if (!summary) continue;
        const timingMeta = timingMetaById.get(convId);
        if (summary.model && summary.model !== UNKNOWN_MODEL_LABEL) {
          resolvedById.set(convId, { model: summary.model, inferred: false, source: 'transcript' });
          progressed = true;
          continue;
        }
        if (timingMeta?.hookModel) {
          resolvedById.set(convId, { model: timingMeta.hookModel, inferred: false, source: 'hook' });
          progressed = true;
          continue;
        }
        const spawn = spawnIndex.get(convId);
        if (!spawn) {
          resolvedById.set(convId, { model: AGENT_MODEL_LABEL, inferred: false, source: null });
          progressed = true;
          continue;
        }
        if (spawn.model) {
          resolvedById.set(convId, { model: spawn.model, inferred: false, source: 'swarm' });
          progressed = true;
          continue;
        }
        const parentResolved = resolvedById.get(spawn.parentConvId);
        const specLower = String(spawn.modelSpec || 'inherit').toLowerCase();
        if ((specLower === 'inherit' || !specLower) && !spawn.parentStepModel && activeIds.has(spawn.parentConvId) && !parentResolved) {
          continue;
        }
        const rawParentModel = spawn.parentStepModel
          ?? parentResolved?.model
          ?? inferModelAtTime(modelTimeline, spawn.ts);
        const cleanParent = rawParentModel && rawParentModel !== UNKNOWN_MODEL_LABEL && rawParentModel !== AGENT_MODEL_LABEL
          ? rawParentModel
          : null;
        const aliasRes = resolveSubagentModelAlias(spawn.modelSpec, cleanParent);
        if (aliasRes.model) {
          resolvedById.set(convId, { model: aliasRes.model, inferred: aliasRes.inferred, source: 'parent-spawn' });
        } else {
          resolvedById.set(convId, { model: AGENT_MODEL_LABEL, inferred: false, source: null });
        }
        progressed = true;
      }
      if (!progressed) break;
    }
    for (const convId of activeIds) {
      if (!resolvedById.has(convId)) {
        resolvedById.set(convId, { model: AGENT_MODEL_LABEL, inferred: false, source: null });
      }
    }

    let postInstallUserConvs = 0;
    let postInstallCoveredConvs = 0;

    for (const convId of activeIds) {
      const summary = cache.files[convId];
      if (!summary) continue;

      const timingMeta = timingMetaById.get(convId) || { hasTimings: false, workspace: null, surface: null, hookModel: null };
      const surface = timingMeta.surface || summary.surface || 'desktop';
      const srcEntry = sourceStats[surface];
      if (srcEntry) {
        srcEntry.detected = true;
        srcEntry.totalConversations += 1;
        srcEntry.steps += summary.stepCount || 0;
        srcEntry.freshTokens += (summary.inputTokens || 0) + (summary.outputTokens || 0);
      }

      if (surfaceFlags[surface] === false) {
        if (srcEntry) srcEntry.excludedConversations += 1;
        continue;
      }
      if (srcEntry) srcEntry.includedConversations += 1;

      const resolved = resolvedById.get(convId);
      const spawn = spawnIndex.get(convId);
      const isAgent = summary.kind === 'agent';
      if (!isAgent) {
        totalUserConvs += 1;
        if (timingMeta.hasTimings) hookCoveredUserConvs += 1;
        if (firstHookEventAtMs !== null && (summary.updatedAtMs || 0) >= firstHookEventAtMs) {
          postInstallUserConvs += 1;
          if (timingMeta.hasTimings) postInstallCoveredConvs += 1;
        }
      }
      const promptTotal = summary.inputTokens + summary.cacheReadTokens;

      let convCostUsd = 0;
      let convFullCostUsd = 0;
      for (const [rawModelName, bucket] of Object.entries(summary.modelBuckets || {})) {
        const modelName = rawModelName === UNKNOWN_MODEL_LABEL ? resolved.model : rawModelName;
        if (modelName === UNKNOWN_MODEL_LABEL || modelName === AGENT_MODEL_LABEL) {
          unknownSteps += bucket.steps;
        } else if (rawModelName === UNKNOWN_MODEL_LABEL && resolved.inferred) {
          inferredSteps += bucket.steps;
        } else {
          explicitSteps += bucket.steps;
        }

        const cost = estimateTokenCost(modelName, {
          uncachedInputTokens: bucket.inputTokens,
          cacheReadTokens: bucket.cacheReadTokens,
          outputTokens: bucket.outputTokens,
        });
        convCostUsd += cost.estimatedCostUsd;
        convFullCostUsd += cost.fullCostWithoutCacheUsd;

        const target = modelMap.get(modelName) ?? {
          model: modelName,
          ...createEmptyBucket(),
          totalTokens: 0,
          freshTokens: 0,
          cacheHitRate: 0,
          inferredSteps: 0,
          agentSteps: 0,
          agentFreshTokens: 0,
          estimatedCostUsd: 0,
          fullCostWithoutCacheUsd: 0,
        };
        target.inputTokens += bucket.inputTokens;
        target.cacheReadTokens += bucket.cacheReadTokens;
        target.outputTokens += bucket.outputTokens;
        target.steps += bucket.steps;
        target.totalTokens += bucket.inputTokens + bucket.cacheReadTokens + bucket.outputTokens;
        target.freshTokens += bucket.inputTokens + bucket.outputTokens;
        target.estimatedCostUsd += cost.estimatedCostUsd;
        target.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;
        if (rawModelName === UNKNOWN_MODEL_LABEL && resolved.inferred) {
          target.inferredSteps += bucket.steps;
        }
        if (isAgent) {
          target.agentSteps += bucket.steps;
          target.agentFreshTokens += bucket.inputTokens + bucket.outputTokens;
        }
        modelMap.set(modelName, target);
      }

      const conv = {
        conversationId: convId,
        kind: isAgent ? 'agent' : 'user',
        parentId: spawn?.parentConvId ?? summary.parentId ?? null,
        surface,
        workspace: timingMeta.workspace ?? null,
        updatedAtMs: summary.updatedAtMs,
        model: resolved.model,
        modelInferred: resolved.inferred,
        modelSource: resolved.source ?? null,
        contextUsedTokens: summary.latestContextUsed,
        inputTokens: summary.inputTokens,
        cacheReadTokens: summary.cacheReadTokens,
        outputTokens: summary.outputTokens,
        freshTokens: summary.inputTokens + summary.outputTokens,
        totalTokens: promptTotal + summary.outputTokens,
        cacheHitRate: promptTotal > 0 ? Number(((summary.cacheReadTokens / promptTotal) * 100).toFixed(1)) : 0,
        stepCount: summary.stepCount,
        compactions: (summary.autoCompactions || 0) + (summary.manualCompactions || 0),
        estimatedCostUsd: roundUsd(convCostUsd),
        _rawCostUsd: convCostUsd,
        _rawFullCostUsd: convFullCostUsd,
      };
      conversations.push(conv);

      const surfBucket = surfaceMap.get(surface) ?? {
        surface,
        conversations: 0,
        steps: 0,
        freshTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      surfBucket.conversations += 1;
      surfBucket.steps += summary.stepCount;
      surfBucket.freshTokens += summary.inputTokens + summary.outputTokens;
      surfBucket.totalTokens += promptTotal + summary.outputTokens;
      surfBucket.estimatedCostUsd += convCostUsd;
      surfaceMap.set(surface, surfBucket);

      grandInput += summary.inputTokens;
      grandCacheRead += summary.cacheReadTokens;
      grandOutput += summary.outputTokens;
      grandSteps += summary.stepCount;
      grandCostUsd += convCostUsd;
      grandFullCostUsd += convFullCostUsd;

      for (const [dateKey, bucket] of Object.entries(summary.dailyBuckets || {})) {
        if (!dateSet.has(dateKey)) continue;
        const target = dailyMap.get(dateKey);
        target.inputTokens += bucket.inputTokens;
        target.cacheReadTokens += bucket.cacheReadTokens;
        target.outputTokens += bucket.outputTokens;
        target.steps += bucket.steps;
        target.totalTokens += bucket.inputTokens + bucket.cacheReadTokens + bucket.outputTokens;
        target.freshTokens += bucket.inputTokens + bucket.outputTokens;

        const byMod = summary.dailyModelBuckets?.[dateKey];
        if (byMod) {
          for (const [rawModelName, modBucket] of Object.entries(byMod)) {
            const modelName = rawModelName === UNKNOWN_MODEL_LABEL ? resolved.model : rawModelName;
            const dayCost = estimateTokenCost(modelName, {
              uncachedInputTokens: modBucket.inputTokens,
              cacheReadTokens: modBucket.cacheReadTokens,
              outputTokens: modBucket.outputTokens,
            });
            target.estimatedCostUsd += dayCost.estimatedCostUsd;
            target.fullCostWithoutCacheUsd += dayCost.fullCostWithoutCacheUsd;
          }
        }
      }
    }

    conversations.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const byId = new Map(conversations.map((c) => [c.conversationId, c]));
    const subagentsByRoot = Object.create(null);

    for (const conv of conversations) {
      if (conv.kind !== 'agent') continue;
      let cursor = conv;
      let lastKnownParentId = conv.parentId ?? null;
      const seen = new Set([conv.conversationId]);
      for (let depth = 0; depth < 12 && cursor?.parentId; depth++) {
        if (seen.has(cursor.parentId)) break;
        seen.add(cursor.parentId);
        lastKnownParentId = cursor.parentId;
        const next = byId.get(cursor.parentId);
        if (!next) break;
        cursor = next;
        if (cursor.kind === 'user') {
          conv.rootConversationId = cursor.conversationId;
          if (!conv.workspace && cursor.workspace) {
            conv.workspace = cursor.workspace;
          }
          break;
        }
      }

      const rootKey = conv.rootConversationId || lastKnownParentId;
      if (rootKey) {
        const agg = subagentsByRoot[rootKey] ?? (subagentsByRoot[rootKey] = {
          count: 0,
          steps: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          freshTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
        });
        agg.count += 1;
        agg.steps += conv.stepCount;
        agg.inputTokens += conv.inputTokens;
        agg.cacheReadTokens += conv.cacheReadTokens;
        agg.outputTokens += conv.outputTokens;
        agg.freshTokens += conv.freshTokens;
        agg.totalTokens += conv.totalTokens;
        agg.estimatedCostUsd = roundUsd(agg.estimatedCostUsd + conv._rawCostUsd);
      }
    }

    const workspaceMap = new Map();
    for (const conv of conversations) {
      const subAgg = subagentsByRoot[conv.conversationId];
      conv.subagentCount = subAgg?.count ?? 0;
      conv.subagentFreshTokens = subAgg?.freshTokens ?? 0;

      if (conv.workspace) {
        const ws = workspaceMap.get(conv.workspace) ?? {
          workspace: conv.workspace,
          conversations: 0,
          userConversations: 0,
          steps: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          freshTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          fullCostWithoutCacheUsd: 0,
        };
        ws.conversations += 1;
        if (conv.kind === 'user') ws.userConversations += 1;
        ws.steps += conv.stepCount;
        ws.inputTokens += conv.inputTokens;
        ws.cacheReadTokens += conv.cacheReadTokens;
        ws.outputTokens += conv.outputTokens;
        ws.freshTokens += conv.freshTokens;
        ws.totalTokens += conv.totalTokens;
        ws.estimatedCostUsd += conv._rawCostUsd;
        ws.fullCostWithoutCacheUsd += conv._rawFullCostUsd;
        workspaceMap.set(conv.workspace, ws);
      }

      delete conv._rawCostUsd;
      delete conv._rawFullCostUsd;

      const convKey = resolveModelKey(conv.model);
      const overridePreset = capacityOverrides && isValidPresetId(capacityOverrides[convKey])
        ? capacityOverrides[convKey]
        : 'auto';
      const cap = resolveContextCapacity(conv.model === AGENT_MODEL_LABEL ? null : conv.model, overridePreset, {
        observedCompactionTokens: learnedCompactionByModelKey[convKey] ?? null,
        observedFloorTokens: learnedFloorByModelKey[convKey] ?? null,
        currentUsedTokens: conv.contextUsedTokens,
      });
      conv.capacityTokens = cap.capacityTokens;
      conv.contextPercent = cap.capacityTokens > 0
        ? Number(Math.min(100, (conv.contextUsedTokens / cap.capacityTokens) * 100).toFixed(1))
        : 0;
    }

    const daily = dateWindow.map((d) => {
      const item = dailyMap.get(d);
      const cacheSavedUsd = Math.max(0, item.fullCostWithoutCacheUsd - item.estimatedCostUsd);
      return {
        date: item.date,
        inputTokens: item.inputTokens,
        cacheReadTokens: item.cacheReadTokens,
        outputTokens: item.outputTokens,
        steps: item.steps,
        totalTokens: item.totalTokens,
        freshTokens: item.freshTokens,
        estimatedCostUsd: roundUsd(item.estimatedCostUsd),
        cacheSavedUsd: roundUsd(cacheSavedUsd),
      };
    });

    const byModel = [...modelMap.values()]
      .map((m) => {
        const prompt = m.inputTokens + m.cacheReadTokens;
        const saved = Math.max(0, m.fullCostWithoutCacheUsd - m.estimatedCostUsd);
        return {
          model: m.model,
          inputTokens: m.inputTokens,
          cacheReadTokens: m.cacheReadTokens,
          outputTokens: m.outputTokens,
          steps: m.steps,
          totalTokens: m.totalTokens,
          freshTokens: m.freshTokens,
          cacheHitRate: prompt > 0 ? Number(((m.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
          inferredSteps: m.inferredSteps,
          agentSteps: m.agentSteps,
          agentFreshTokens: m.agentFreshTokens,
          estimatedCostUsd: roundUsd(m.estimatedCostUsd),
          cacheSavedUsd: roundUsd(saved),
        };
      })
      .sort((a, b) => b.freshTokens - a.freshTokens);

    const byWorkspace = [...workspaceMap.values()]
      .map((w) => {
        const prompt = w.inputTokens + w.cacheReadTokens;
        const saved = Math.max(0, w.fullCostWithoutCacheUsd - w.estimatedCostUsd);
        return {
          workspace: w.workspace,
          conversations: w.conversations,
          userConversations: w.userConversations,
          steps: w.steps,
          inputTokens: w.inputTokens,
          cacheReadTokens: w.cacheReadTokens,
          outputTokens: w.outputTokens,
          freshTokens: w.freshTokens,
          totalTokens: w.totalTokens,
          cacheHitRate: prompt > 0 ? Number(((w.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
          estimatedCostUsd: roundUsd(w.estimatedCostUsd),
          cacheSavedUsd: roundUsd(saved),
        };
      })
      .sort((a, b) => b.freshTokens - a.freshTokens);

    const bySurface = [...surfaceMap.values()]
      .map((s) => ({
        ...s,
        estimatedCostUsd: roundUsd(s.estimatedCostUsd),
      }))
      .sort((a, b) => b.freshTokens - a.freshTokens);

    const sumDays = (list, key) => list.reduce((acc, d) => acc + d[key], 0);
    const todayBucket = daily[daily.length - 1];
    const last7 = daily.slice(-7);
    const activeDays = daily.filter((d) => d.totalTokens > 0).length;
    const grandSavedUsd = Math.max(0, grandFullCostUsd - grandCostUsd);
    const grandSavedPct = grandFullCostUsd > 0
      ? Number(((grandSavedUsd / grandFullCostUsd) * 100).toFixed(1))
      : 0;

    // Build exact per-conversation today map AND include archived ledger usage for today when `keepLedger` is on,
    // so dailyBudget and hook budget alerts never regress when a conversation is deleted or before dashboard refreshes.
    const todayByConv = Object.create(null);
    let todayTotalTokens = todayBucket?.totalTokens ?? 0;
    let todayFreshTokens = todayBucket?.freshTokens ?? 0;
    let todayCacheReadTokens = todayBucket?.cacheReadTokens ?? 0;
    let todayOutputTokens = todayBucket?.outputTokens ?? 0;
    let todayCostUsd = todayBucket?.estimatedCostUsd ?? 0;

    if (todayKey) {
      for (const conv of conversations) {
        const summary = cache.files[conv.conversationId];
        const b = summary?.dailyBuckets?.[todayKey];
        if (!b || !b.steps) continue;
        let convTodayCost = 0;
        const byMod = summary.dailyModelBuckets?.[todayKey];
        if (byMod) {
          for (const [rawModelName, modBucket] of Object.entries(byMod)) {
            const modelName = rawModelName === UNKNOWN_MODEL_LABEL ? conv.model : rawModelName;
            convTodayCost += estimateTokenCost(modelName, {
              uncachedInputTokens: modBucket.inputTokens,
              cacheReadTokens: modBucket.cacheReadTokens,
              outputTokens: modBucket.outputTokens,
            }).estimatedCostUsd;
          }
        }
        todayByConv[conv.conversationId] = {
          freshTokens: (b.inputTokens || 0) + (b.outputTokens || 0),
          costUsd: roundUsd(convTodayCost),
        };
      }

      if (keepLedger && cache.ledger) {
        for (const [, entry] of Object.entries(cache.ledger)) {
          const entrySurface = entry.surface || 'desktop';
          if (surfaceFlags[entrySurface] === false) continue;
          const b = entry.dailyBuckets?.[todayKey];
          if (!b || !b.steps) continue;
          todayFreshTokens += (b.inputTokens || 0) + (b.outputTokens || 0);
          todayCacheReadTokens += b.cacheReadTokens || 0;
          todayOutputTokens += b.outputTokens || 0;
          todayTotalTokens += (b.inputTokens || 0) + (b.cacheReadTokens || 0) + (b.outputTokens || 0);
          const byMod = entry.dailyModelBuckets?.[todayKey];
          if (byMod) {
            for (const [rawModelName, modBucket] of Object.entries(byMod)) {
              const modelName = rawModelName === UNKNOWN_MODEL_LABEL ? entry.model : rawModelName;
              todayCostUsd += estimateTokenCost(modelName, {
                uncachedInputTokens: modBucket.inputTokens,
                cacheReadTokens: modBucket.cacheReadTokens,
                outputTokens: modBucket.outputTokens,
              }).estimatedCostUsd;
            }
          }
        }
      }
    }
    todayCostUsd = roundUsd(todayCostUsd);

    // Persist dedicated tiny `calibration.json` for O(1) hook reads and honest disk sync status.
    const todaySummary = {
      dateKey: todayKey,
      costUsd: todayCostUsd,
      freshTokens: todayFreshTokens,
      byConv: todayByConv,
    };
    const existingCalFile = loadCalibrationFile(calPath);
    const nextCalPayload = {
      version: CALIBRATION_VERSION,
      ...calibration,
      today: todaySummary,
      budgetAlerted: existingCalFile?.budgetAlerted ?? null,
    };
    let calWriteFailed = false;
    if (persistCache && (!existingCalFile || !calibrationPayloadEquals(existingCalFile, nextCalPayload))) {
      calWriteFailed = !saveJsonAtomic(calPath, nextCalPayload);
    }
    const calFileExists = existsSync(calPath);
    const calibrationSynced = Boolean(calFileExists && !calWriteFailed);

    const sources = VALID_SURFACES.map((s) => sourceStats[s]);
    const totalUnreadable = sources.reduce((acc, s) => acc + (s.unreadableTranscripts || 0), 0);
    const totalInFlight = sources.reduce((acc, s) => acc + (s.inFlightTranscripts || 0), 0);

    base = {
      fingerprint: baseFingerprint,
      conversations,
      subagentsByRoot,
      daily,
      byModel,
      byWorkspace,
      bySurface,
      sources,
      diagnostics: {
        cacheStatus: loaded.status,
        cacheVersion: CACHE_VERSION,
        cacheSizeBytes,
        cacheWriteFailed,
        cachedEntries: activeIds.size,
        ledgerEntries: Object.keys(cache.ledger || {}).length,
        calibrationFileExists: calFileExists,
        calibrationWriteFailed: calWriteFailed,
        calibrationSynced,
        unreadableTranscripts: totalUnreadable,
        inFlightTranscripts: totalInFlight,
        totalUserConversations: totalUserConvs,
        hookCoveredUserConversations: hookCoveredUserConvs,
        firstHookEventAtMs,
        postInstallUserConversations: postInstallUserConvs,
        postInstallCoveredConversations: postInstallCoveredConvs,
        totalSteps: explicitSteps + inferredSteps + unknownSteps,
        explicitSteps,
        inferredSteps,
        unknownSteps,
      },
      totals: {
        conversations: conversations.length,
        userConversations: conversations.filter((c) => c.kind === 'user').length,
        activeDays,
        inputTokens: grandInput,
        cacheReadTokens: grandCacheRead,
        outputTokens: grandOutput,
        freshTokens: grandInput + grandOutput,
        totalTokens: grandInput + grandCacheRead + grandOutput,
        steps: grandSteps,
        estimatedCostUsd: roundUsd(grandCostUsd),
        cacheSavedUsd: roundUsd(grandSavedUsd),
        cacheSavedPercent: grandSavedPct,
        todayTokens: todayTotalTokens,
        todayFreshTokens,
        todayCacheReadTokens,
        todayOutputTokens,
        todayCostUsd,
        last7dTokens: sumDays(last7, 'totalTokens'),
        last7dFreshTokens: sumDays(last7, 'freshTokens'),
        last7dCostUsd: roundUsd(sumDays(last7, 'estimatedCostUsd')),
        last30dTokens: sumDays(daily, 'totalTokens'),
        last30dFreshTokens: sumDays(daily, 'freshTokens'),
        last30dCostUsd: roundUsd(sumDays(daily, 'estimatedCostUsd')),
        last30dCacheSavedUsd: roundUsd(sumDays(daily, 'cacheSavedUsd')),
      },
      calibration,
    };
    setBaseRollupCache(cachePath, base);
  }

  const outputConversations = overlayConversationTitles(base.conversations, discovered, hostTitles, withHeaders);

  let ranged = null;
  let heatmap = null;
  if (VALID_RANGE_DAYS.includes(rangeDays)) {
    const ledgerConvs = [];
    const files = { ...cache.files };
    if (keepLedger && cache.ledger) {
      for (const [id, entry] of Object.entries(cache.ledger)) {
        const entrySurface = entry.surface || 'desktop';
        if (surfaceFlags[entrySurface] === false) continue;
        const key = `${LEDGER_PREFIX}${id}`;
        files[key] = entry;
        ledgerConvs.push({
          conversationId: key,
          kind: entry.kind,
          model: entry.model,
          workspace: null,
          surface: entrySurface,
          updatedAtMs: entry.updatedAtMs,
          archived: true,
          title: null,
        });
      }
    }
    const offset = Number.isInteger(rangeOffset) && rangeOffset > 0 ? rangeOffset : 0;
    const allConvs = [...outputConversations, ...ledgerConvs];
    ranged = computeRangeRollup({
      conversations: allConvs,
      files,
      rangeDays,
      nowMs: nowMs - offset * rangeDays * DAY_MS,
    });
    ranged.offset = offset;
    ranged.startKey = ranged.series[0]?.key ?? null;
    ranged.endKey = ranged.series[ranged.series.length - 1]?.key ?? null;
    heatmap = computeHeatmap({ conversations: allConvs, files, nowMs });
  }

  return {
    timezone: 'UTC+8',
    ...(ranged ? { range: ranged, heatmap } : {}),
    conversations: outputConversations,
    subagentsByRoot: base.subagentsByRoot,
    daily: base.daily,
    byModel: base.byModel,
    byWorkspace: base.byWorkspace,
    bySurface: base.bySurface,
    sources: base.sources,
    diagnostics: base.diagnostics,
    totals: base.totals,
    calibration: base.calibration,
  };
}

function addBucket(target, bucket) {
  target.inputTokens += bucket.inputTokens || 0;
  target.cacheReadTokens += bucket.cacheReadTokens || 0;
  target.outputTokens += bucket.outputTokens || 0;
  target.steps += bucket.steps || 0;
}

function finalizeUsage(entry) {
  const prompt = entry.inputTokens + entry.cacheReadTokens;
  const saved = Math.max(0, entry.fullCostWithoutCacheUsd - entry.estimatedCostUsd);
  const { fullCostWithoutCacheUsd, ...rest } = entry;
  return {
    ...rest,
    freshTokens: entry.inputTokens + entry.outputTokens,
    totalTokens: prompt + entry.outputTokens,
    cacheHitRate: prompt > 0 ? Number(((entry.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
    estimatedCostUsd: roundUsd(entry.estimatedCostUsd),
    cacheSavedUsd: roundUsd(saved),
  };
}

function emptyUsage(extra = {}) {
  return { ...extra, ...createEmptyBucket(), estimatedCostUsd: 0, fullCostWithoutCacheUsd: 0 };
}

/**
 * Usage restricted to the last `rangeDays` UTC+8 days (hourly series for `1`), with model,
 * workspace, surface, session rankings and per-model performance comparison (TPS / P50 / P95 / cache).
 */
function computeRangeRollup({ conversations, files, rangeDays, nowMs }) {
  const dates = buildLastNDates(rangeDays, nowMs);
  const dateSet = new Set(dates);
  const hourly = rangeDays === 1;
  const todayKey = dates[dates.length - 1];
  const seriesKeys = hourly
    ? Array.from({ length: 24 }, (_, h) => `${todayKey}T${String(h).padStart(2, '0')}`)
    : dates;
  const series = new Map(seriesKeys.map((key) => [key, emptyUsage({ key, models: {} })]));
  const addSeriesModel = (slot, modelName, bucket) => {
    const m = slot.models[modelName] ?? (slot.models[modelName] = { input: 0, output: 0, cache: 0 });
    m.input += bucket.inputTokens || 0;
    m.output += bucket.outputTokens || 0;
    m.cache += bucket.cacheReadTokens || 0;
  };
  const models = new Map();
  const perfByModel = new Map();
  const workspaces = new Map();
  const surfaces = new Map();
  const sessions = [];
  const totals = emptyUsage({ conversations: 0, userConversations: 0 });
  const activeDates = new Set();
  let archivedInRange = 0;

  for (const conv of conversations) {
    const summary = files[conv.conversationId];
    if (!summary) continue;
    const usage = emptyUsage();

    for (const [dateKey, byModel] of Object.entries(summary.dailyModelBuckets || {})) {
      if (!dateSet.has(dateKey)) continue;
      for (const [rawModel, bucket] of Object.entries(byModel)) {
        const modelName = rawModel === UNKNOWN_MODEL_LABEL ? conv.model : rawModel;
        const cost = estimateTokenCost(modelName, {
          uncachedInputTokens: bucket.inputTokens,
          cacheReadTokens: bucket.cacheReadTokens,
          outputTokens: bucket.outputTokens,
        });
        const modelEntry = models.get(modelName) ?? emptyUsage({ model: modelName, agentSteps: 0 });
        addBucket(modelEntry, bucket);
        modelEntry.estimatedCostUsd += cost.estimatedCostUsd;
        modelEntry.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;
        if (conv.kind === 'agent') modelEntry.agentSteps += bucket.steps || 0;
        models.set(modelName, modelEntry);

        addBucket(usage, bucket);
        usage.estimatedCostUsd += cost.estimatedCostUsd;
        usage.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;

        if (!hourly) {
          const day = series.get(dateKey);
          addBucket(day, bucket);
          addSeriesModel(day, modelName, bucket);
          day.estimatedCostUsd += cost.estimatedCostUsd;
          day.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;
        }
        if ((bucket.steps || 0) > 0) activeDates.add(dateKey);
      }
    }

    // Aggregate unbiased per-model latency histogram & TPS samples within the selected date window.
    for (const [dateKey, byModel] of Object.entries(summary.dailyModelPerf || {})) {
      if (!dateSet.has(dateKey)) continue;
      for (const [rawModel, pb] of Object.entries(byModel || {})) {
        const modelName = rawModel === UNKNOWN_MODEL_LABEL ? conv.model : rawModel;
        const acc = perfByModel.get(modelName) ?? {
          model: modelName,
          measuredSteps: 0,
          outputTokens: 0,
          elapsedSec: 0,
          durationCounts: new Map(),
        };
        acc.measuredSteps += pb.measuredSteps || 0;
        acc.outputTokens += pb.outputTokens || 0;
        acc.elapsedSec += pb.elapsedSec || 0;
        if (pb.durationCounts && typeof pb.durationCounts === 'object') {
          for (const [secStr, cnt] of Object.entries(pb.durationCounts)) {
            const val = Number(secStr);
            const n = Number(cnt);
            if (Number.isFinite(val) && val > 0 && Number.isFinite(n) && n > 0) {
              acc.durationCounts.set(val, (acc.durationCounts.get(val) || 0) + n);
            }
          }
        } else if (Array.isArray(pb.durations)) {
          for (const d of pb.durations) {
            if (Number.isFinite(d) && d > 0) {
              acc.durationCounts.set(d, (acc.durationCounts.get(d) || 0) + 1);
            }
          }
        }
        perfByModel.set(modelName, acc);
      }
    }

    if (hourly) {
      const hourlyModelEntries = Object.entries(summary.hourlyModelBuckets || {});
      if (hourlyModelEntries.length > 0) {
        for (const [hourKey, byModel] of hourlyModelEntries) {
          const slot = series.get(hourKey);
          if (!slot) continue;
          for (const [rawModel, bucket] of Object.entries(byModel || {})) {
            const modelName = rawModel === UNKNOWN_MODEL_LABEL ? conv.model : rawModel;
            const cost = estimateTokenCost(modelName, {
              uncachedInputTokens: bucket.inputTokens,
              cacheReadTokens: bucket.cacheReadTokens,
              outputTokens: bucket.outputTokens,
            });
            addBucket(slot, bucket);
            addSeriesModel(slot, modelName, bucket);
            slot.estimatedCostUsd += cost.estimatedCostUsd;
            slot.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;
          }
        }
      } else {
        for (const [hourKey, bucket] of Object.entries(summary.hourlyBuckets || {})) {
          const slot = series.get(hourKey);
          if (!slot) continue;
          const cost = estimateTokenCost(conv.model, {
            uncachedInputTokens: bucket.inputTokens,
            cacheReadTokens: bucket.cacheReadTokens,
            outputTokens: bucket.outputTokens,
          });
          addBucket(slot, bucket);
          addSeriesModel(slot, conv.model, bucket);
          slot.estimatedCostUsd += cost.estimatedCostUsd;
          slot.fullCostWithoutCacheUsd += cost.fullCostWithoutCacheUsd;
        }
      }
    }
    if (usage.steps === 0) continue;

    totals.conversations += 1;
    if (conv.kind === 'user') totals.userConversations += 1;
    if (conv.archived) archivedInRange += 1;
    addBucket(totals, usage);
    totals.estimatedCostUsd += usage.estimatedCostUsd;
    totals.fullCostWithoutCacheUsd += usage.fullCostWithoutCacheUsd;

    if (conv.workspace) {
      const ws = workspaces.get(conv.workspace) ?? emptyUsage({ workspace: conv.workspace, conversations: 0 });
      addBucket(ws, usage);
      ws.conversations += 1;
      ws.estimatedCostUsd += usage.estimatedCostUsd;
      ws.fullCostWithoutCacheUsd += usage.fullCostWithoutCacheUsd;
      workspaces.set(conv.workspace, ws);
    }
    const surfaceKey = conv.surface || 'desktop';
    const surf = surfaces.get(surfaceKey) ?? emptyUsage({ surface: surfaceKey, conversations: 0 });
    addBucket(surf, usage);
    surf.conversations += 1;
    surf.estimatedCostUsd += usage.estimatedCostUsd;
    surf.fullCostWithoutCacheUsd += usage.fullCostWithoutCacheUsd;
    surfaces.set(surfaceKey, surf);

    sessions.push(finalizeUsage({
      ...usage,
      conversationId: conv.conversationId,
      kind: conv.kind,
      title: conv.title ?? null,
      rootConversationId: conv.rootConversationId ?? null,
      model: conv.model,
      workspace: conv.workspace ?? null,
      surface: surfaceKey,
      updatedAtMs: conv.updatedAtMs,
      archived: Boolean(conv.archived),
    }));
  }

  const byFresh = (a, b) => b.freshTokens - a.freshTokens;
  const finalizedModels = [...models.values()].map(finalizeUsage).sort(byFresh);
  const modelPerf = finalizedModels.map((m) => {
    const p = perfByModel.get(m.model);
    const weightedTps = p && p.elapsedSec > 0 ? Number((p.outputTokens / p.elapsedSec).toFixed(1)) : null;
    const p50Raw = p?.durationCounts?.size ? quantileFromHistogram(p.durationCounts, 0.5) : null;
    const p95Raw = p?.durationCounts?.size ? quantileFromHistogram(p.durationCounts, 0.95) : null;
    const medianLatencySec = p50Raw !== null ? Number(p50Raw.toFixed(2)) : null;
    const p95LatencySec = p95Raw !== null ? Number(p95Raw.toFixed(2)) : null;
    return {
      model: m.model,
      measuredSteps: p?.measuredSteps ?? 0,
      totalSteps: m.steps,
      weightedTps,
      medianLatencySec,
      p95LatencySec,
      cacheHitRate: m.cacheHitRate,
      avgOutputTokens: p && p.measuredSteps > 0 ? Math.round(p.outputTokens / p.measuredSteps) : null,
      freshTokens: m.freshTokens,
      estimatedCostUsd: m.estimatedCostUsd,
    };
  });

  const totalsOut = finalizeUsage(totals);
  totalsOut.activeDays = activeDates.size;
  totalsOut.cacheSavedPercent = totals.fullCostWithoutCacheUsd > 0
    ? Number(((Math.max(0, totals.fullCostWithoutCacheUsd - totals.estimatedCostUsd) / totals.fullCostWithoutCacheUsd) * 100).toFixed(1))
    : 0;

  return {
    days: rangeDays,
    granularity: hourly ? 'hour' : 'day',
    series: [...series.values()].map(finalizeUsage),
    totals: totalsOut,
    byModel: finalizedModels,
    modelPerf,
    byWorkspace: [...workspaces.values()].map(finalizeUsage).sort(byFresh),
    bySurface: [...surfaces.values()].map(finalizeUsage).sort(byFresh),
    sessions: sessions.sort(byFresh).slice(0, MAX_RANGE_SESSIONS),
    ledgerConversations: archivedInRange,
  };
}

/** Daily totals for a GitHub-style calendar heatmap (last 26 weeks, UTC+8). */
function computeHeatmap({ conversations, files, nowMs }) {
  const dates = buildLastNDates(HEATMAP_DAYS, nowMs);
  const days = new Map(dates.map((date) => [date, { date, freshTokens: 0, totalTokens: 0, steps: 0 }]));
  for (const conv of conversations) {
    const summary = files[conv.conversationId];
    for (const [dateKey, bucket] of Object.entries(summary?.dailyBuckets || {})) {
      const day = days.get(dateKey);
      if (!day) continue;
      day.freshTokens += bucket.inputTokens + bucket.outputTokens;
      day.totalTokens += bucket.inputTokens + bucket.cacheReadTokens + bucket.outputTokens;
      day.steps += bucket.steps;
    }
  }
  return [...days.values()];
}
