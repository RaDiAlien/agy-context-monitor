import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeConversationMetrics } from '../sidecars/dashboard/lib/metrics.mjs';
import { cleanModelName, isInternalWorkerModel, prettifyModelId } from '../sidecars/dashboard/lib/models.mjs';
import {
  deriveAppDataDirFromTranscriptPath,
  GUID_RE,
  resolveSurfaceFromPath,
  sanitizeWorkspaceName,
} from '../sidecars/dashboard/lib/paths.mjs';
import { readPreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import {
  readConversationHeader,
  readConversationTranscript,
  readHookTimings,
} from '../sidecars/dashboard/lib/transcript.mjs';
import {
  computeDailyBudgetStatus,
  computeTranscriptTodayUsage,
  readCachedCalibration,
  recordDailyBudgetAlert,
  recordObservedCalibration,
  toUtc8DateKey,
} from '../sidecars/dashboard/lib/usage-rollup.mjs';
import {
  assertRegularFile,
  ensurePrivateDataDirectory,
  hardenTimingsPermissions,
} from '../sidecars/dashboard/lib/storage.mjs';

const MAX_TIMING_FILE_BYTES = 2 * 1024 * 1024;
const KEEP_RECENT_LINES = 4000;
const SUBAGENT_INPUT_RE = /\[Message\][\s\S]*\bsender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const SIDECAR_URL = 'sidecar://agy-context-monitor/dashboard/';

function readAllStdin() {
  return new Promise((resolvePromise) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function resolvePluginDataDir(env = process.env) {
  if (env.PLUGIN_DATA) {
    return resolve(env.PLUGIN_DATA);
  }
  const appData = env.ANTIGRAVITY_APP_DATA_DIR
    ? resolve(env.ANTIGRAVITY_APP_DATA_DIR)
    : join(homedir(), '.gemini', 'antigravity');
  return join(appData, 'plugin_data', 'agy-context-monitor');
}

function cleanModel(modelName) {
  return cleanModelName(modelName) ?? undefined;
}

function formatCompactTokens(num) {
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(2)}K`;
  return String(Math.round(num));
}

function zeroTokenMarkdownStep(markdown) {
  return {
    systemMessage: {
      systemMessage: '',
      metadata: {
        user_markdown: markdown,
      },
    },
  };
}

function trimIfOversized(filePath) {
  try {
    const stats = statSync(filePath);
    if (stats.size <= MAX_TIMING_FILE_BYTES) return;
    const lines = readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    const kept = lines.slice(-KEEP_RECENT_LINES).join('\n') + '\n';
    writeFileSync(filePath, kept, { encoding: 'utf8', mode: 0o600 });
    chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal: never interrupt agent lifecycle for log trimming.
  }
}

function buildRecord(payload, nowMs) {
  const hookEventName = String(payload?.hookEventName || '');
  const eventMap = {
    SessionStart: 'start',
    PreInvocation: 'pre',
    PostInvocation: 'post',
    Stop: 'stop',
  };
  const event = eventMap[hookEventName];
  if (!event) return null;

  const record = {
    ts: nowMs,
    event,
  };

  if (Number.isFinite(payload.invocationNum)) {
    record.inv = payload.invocationNum;
  }
  if (Number.isFinite(payload.initialNumSteps)) {
    record.steps = payload.initialNumSteps;
  }
  if (Number.isFinite(payload.executionNum)) {
    record.exec = payload.executionNum;
  }
  if (typeof payload.terminationReason === 'string' && /^[a-z0-9_:-]{1,64}$/i.test(payload.terminationReason)) {
    record.reason = payload.terminationReason;
  }
  const model = cleanModel(payload.modelName);
  if (model) {
    record.model = model;
  }

  const rawWs = (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || payload.cwd || '';
  const ws = sanitizeWorkspaceName(rawWs);
  if (ws) {
    record.ws = ws;
  }

  if (typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()) {
    record.surface = resolveSurfaceFromPath(payload.transcriptPath);
  }

  return record;
}

function buildSessionStartPill(payload, prefs) {
  if (prefs.sessionStartPill === false) return null;
  if (typeof payload?.lastUserInput === 'string' && SUBAGENT_INPUT_RE.test(payload.lastUserInput)) {
    return null;
  }
  if (typeof payload?.transcriptPath === 'string' && payload.transcriptPath.trim() && existsSync(payload.transcriptPath)) {
    if (readConversationHeader(payload.transcriptPath).kind === 'agent') {
      return null;
    }
  }
  const isZh = prefs.locale !== 'en';
  const markdown = isZh
    ? `📊 [上下文与速率](${SIDECAR_URL})`
    : `📊 [Context & TPS](${SIDECAR_URL})`;
  return { injectSteps: [zeroTokenMarkdownStep(markdown)] };
}

function resolveHookFallbackModel(timings) {
  for (let i = (timings?.events?.length || 0) - 1; i >= 0; i--) {
    const raw = timings.events[i]?.model;
    if (raw && !isInternalWorkerModel(raw)) {
      const pretty = prettifyModelId(raw);
      if (pretty) return { name: pretty, inferred: false, source: 'hook' };
    }
  }
  return null;
}

function formatForecastHint(forecast, isZh) {
  const turns = forecast?.turnsRemaining;
  const steps = forecast?.stepsRemaining;
  if (isZh) {
    if (Number.isFinite(turns) && turns >= 1 && Number.isFinite(steps)) {
      return `，预计约还能 ${turns} 轮对话（≈ ${steps} 次调用）后自动压缩`;
    }
    if (Number.isFinite(turns) && turns >= 1) {
      return `，预计约还能 ${turns} 轮对话后自动压缩`;
    }
    if (Number.isFinite(turns) && turns === 0) {
      return '，下一轮很可能触发自动压缩';
    }
    if (Number.isFinite(steps)) {
      return `，预计约 ${steps} 次调用后自动压缩`;
    }
    return '';
  }
  if (Number.isFinite(turns) && turns >= 1 && Number.isFinite(steps)) {
    return `, ~${turns} turns (≈ ${steps} calls) until auto-compaction`;
  }
  if (Number.isFinite(turns) && turns >= 1) {
    return `, ~${turns} turns until auto-compaction`;
  }
  if (Number.isFinite(turns) && turns === 0) {
    return ', next turn will likely auto-compact';
  }
  if (Number.isFinite(steps)) {
    return `, ~${steps} calls until auto-compaction`;
  }
  return '';
}

function maybeBuildBudgetNotice(prefs, calibration, transcript, convId, fallbackModel, hookEnv, nowMs) {
  if (!prefs?.dailyBudget?.enabled) return null;
  const todayKey = toUtc8DateKey(nowMs);
  if (!todayKey) return null;

  // Combine cached cross-session today totals with this conversation's live transcript delta so
  // crossing the budget threshold triggers immediately even if the dashboard has not refreshed.
  const cachedToday = calibration?.today?.dateKey === todayKey ? calibration.today : null;
  const prevConv = cachedToday?.byConv?.[convId] ?? { costUsd: 0, freshTokens: 0 };
  const liveConv = computeTranscriptTodayUsage(transcript, todayKey, fallbackModel?.name ?? null);
  const liveTodayCost = Math.max(0, (cachedToday?.costUsd ?? 0) - (prevConv.costUsd || 0)) + liveConv.costUsd;
  const liveTodayFresh = Math.max(0, (cachedToday?.freshTokens ?? 0) - (prevConv.freshTokens || 0)) + liveConv.freshTokens;

  const status = computeDailyBudgetStatus(prefs.dailyBudget, {
    todayCostUsd: liveTodayCost,
    todayFreshTokens: liveTodayFresh,
  });
  if (status.status !== 'warning' && status.status !== 'exceeded') return null;

  const rank = { ok: 0, warning: 1, exceeded: 2 };
  const prev = calibration?.budgetAlerted;
  if (prev?.dateKey === todayKey && (rank[prev.level] || 0) >= rank[status.status]) {
    return null;
  }

  const nextCal = {
    ...(calibration || {}),
    today: {
      dateKey: todayKey,
      costUsd: Number(liveTodayCost.toFixed(4)),
      freshTokens: liveTodayFresh,
      byConv: { ...(cachedToday?.byConv || {}), [convId]: liveConv },
    },
  };
  recordDailyBudgetAlert(hookEnv, todayKey, status.status, nextCal);
  const isZh = prefs.locale !== 'en';
  const usedStr = status.metric === 'freshTokens'
    ? formatCompactTokens(status.used)
    : `$${status.used.toFixed(2)}`;
  const limitStr = status.metric === 'freshTokens'
    ? formatCompactTokens(status.limit)
    : `$${status.limit.toFixed(2)}`;
  const icon = status.status === 'exceeded' ? '🚨' : '💡';
  const markdown = isZh
    ? `${icon} 今日用量已达每日预算 **${status.percent}%**（${usedStr} / ${limitStr}）· [查看统计](${SIDECAR_URL})`
    : `${icon} Today's usage is at **${status.percent}%** of daily budget (${usedStr} / ${limitStr}) · [Usage](${SIDECAR_URL})`;
  return zeroTokenMarkdownStep(markdown);
}

function maybeBuildContextAlert(payload, convId, timingFilePath, prefs, pluginDataDir, nowMs) {
  const wantContextAlert = prefs.inlineContextAlert !== false;
  const wantBudgetAlert = prefs.dailyBudget?.enabled === true;
  if (!wantContextAlert && !wantBudgetAlert) return null;

  const transcriptPath = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (!transcriptPath || !existsSync(transcriptPath)) return null;

  const transcript = readConversationTranscript(transcriptPath);
  if (!transcript.exists || transcript.kind === 'agent') return null;

  const timings = readHookTimings(timingFilePath);
  const derivedAppData = deriveAppDataDirFromTranscriptPath(transcriptPath);
  const hookEnv = {
    ...process.env,
    PLUGIN_DATA: pluginDataDir,
    ...(derivedAppData && !process.env.ANTIGRAVITY_APP_DATA_DIR ? { ANTIGRAVITY_APP_DATA_DIR: derivedAppData } : {}),
  };

  // Single O(1) read of tiny `calibration.json` (never parses the full usage cache on hot path).
  let calibration = readCachedCalibration(hookEnv, { fallbackBuild: Boolean(hookEnv.ANTIGRAVITY_APP_DATA_DIR) });
  calibration = recordObservedCalibration(hookEnv, transcript, calibration) || calibration;

  const fallbackModel = resolveHookFallbackModel(timings);
  const injectSteps = [];

  if (wantContextAlert) {
    const tiers = Array.isArray(prefs.alertThresholds) && prefs.alertThresholds.length > 0
      ? prefs.alertThresholds
      : [70, 85, 95];

    const metrics = computeConversationMetrics({
      conversationId: convId,
      transcript,
      timings,
      capacityOverrides: prefs.capacityOverrides,
      calibration,
      fallbackModel,
      alertThresholds: tiers,
    });

    const activeTier = metrics.context.activeAlertTier;
    if (!metrics.context.justCompacted && activeTier !== null) {
      const cycle = metrics.compaction.count || 0;
      const prevTiers = timings.alertedTiersByCycle?.[cycle] || [];
      const maxAlertedTier = prevTiers.length > 0 ? prevTiers[prevTiers.length - 1] : 0;

      if (activeTier > maxAlertedTier) {
        appendFileSync(timingFilePath, `${JSON.stringify({ ts: nowMs, event: 'alert', cycle, tier: activeTier })}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
        chmodSync(timingFilePath, 0o600);

        const isZh = prefs.locale !== 'en';
        const pct = metrics.context.usedPercent.toFixed(1);
        const used = formatCompactTokens(metrics.context.usedTokens);
        const cap = formatCompactTokens(metrics.context.totalTokens);
        const remHint = formatForecastHint(metrics.forecast, isZh);
        const icon = activeTier >= 95 ? '🚨' : (activeTier >= 80 ? '⚠️' : 'ℹ️');
        const actionHint = activeTier >= 85
          ? (isZh ? ' · 建议 `/compact` 或生成交接摘要' : ' · consider `/compact` or handoff')
          : (isZh ? ' · 可留意上下文节奏' : ' · watch context pace');

        const markdown = isZh
          ? `${icon} 上下文窗口已用 **${pct}%**（${used} / ${cap}${remHint}）${actionHint} · [上下文与速率](${SIDECAR_URL})`
          : `${icon} Context window at **${pct}%** (${used} / ${cap}${remHint})${actionHint} · [Context & TPS](${SIDECAR_URL})`;
        injectSteps.push(zeroTokenMarkdownStep(markdown));
      }
    }
  }

  if (wantBudgetAlert) {
    const budgetStep = maybeBuildBudgetNotice(prefs, calibration, transcript, convId, fallbackModel, hookEnv, nowMs);
    if (budgetStep) injectSteps.push(budgetStep);
  }

  return injectSteps.length > 0 ? { injectSteps } : null;
}

async function main() {
  let isStop = process.argv.includes('stop');
  let outputObj = null;
  try {
    const raw = await readAllStdin();
    if (!raw.trim()) return;

    const payload = JSON.parse(raw);
    const hookEventName = String(payload?.hookEventName || '');
    isStop = hookEventName === 'Stop';

    const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
    if (!GUID_RE.test(convId)) return;

    const nowMs = Date.now();
    const record = buildRecord(payload, nowMs);
    if (!record) return;

    const pluginDataDir = resolvePluginDataDir(process.env);
    ensurePrivateDataDirectory(pluginDataDir);
    const timingsDir = join(pluginDataDir, 'timings');
    mkdirSync(timingsDir, { recursive: true, mode: 0o700 });
    if (lstatSync(timingsDir).isSymbolicLink()) return;
    chmodSync(timingsDir, 0o700);
    const filePath = join(timingsDir, `${convId}.jsonl`);
    assertRegularFile(filePath);
    trimIfOversized(filePath);
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(filePath, 0o600);

    if (hookEventName === 'SessionStart') {
      hardenTimingsPermissions(timingsDir);
      const prefs = readPreferences({ ...process.env, PLUGIN_DATA: pluginDataDir });
      outputObj = buildSessionStartPill(payload, prefs);
    } else if (hookEventName === 'PostInvocation' || hookEventName === 'PreInvocation') {
      const prefs = readPreferences({ ...process.env, PLUGIN_DATA: pluginDataDir });
      outputObj = maybeBuildContextAlert(payload, convId, filePath, prefs, pluginDataDir, nowMs);
    }
  } catch {
    // Fail-safe: hook failures must never block or disrupt agent execution.
  } finally {
    if (isStop) {
      process.stdout.write('{"decision":"stop"}\n');
    } else if (outputObj) {
      process.stdout.write(`${JSON.stringify(outputObj)}\n`);
    } else {
      process.stdout.write('{}\n');
    }
  }
}

main();
