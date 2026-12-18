import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildContextGrowthAttribution, clearInsightsCache, readConversationInsights } from '../sidecars/dashboard/lib/insights.mjs';
import { resolveCalibrationPath } from '../sidecars/dashboard/lib/paths.mjs';
import { sanitizePreferences, writePreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import { redactHandoffText } from '../sidecars/dashboard/lib/redaction.mjs';
import { ensurePrivateDataDirectory } from '../sidecars/dashboard/lib/storage.mjs';
import { clearTranscriptCaches } from '../sidecars/dashboard/lib/transcript.mjs';
import { clearRollupCache, computeUsageRollup, readCachedCalibration } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { createDashboardService, startServer } from '../sidecars/dashboard/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

const writeJsonl = (file, rows) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const header = (start, end) => `Created At: ${start}\nCompleted At: ${end}\n`;

function mkConv(appData, id, rows, { full = null } = {}) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript.jsonl');
  writeJsonl(file, rows);
  if (full) writeJsonl(join(logs, 'transcript_full.jsonl'), full);
  return file;
}

function runHook(args, payload, env) {
  return spawnSync('node', ['./hooks/record-timing.mjs', ...args], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('v1.6.1 P0: redaction catches bare password=/token=/API_KEY=, JSON secrets, PKCS#8 private keys, and file:// URIs', () => {
  const pkcs8 = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----';
  const rsa = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAxyz123\n-----END RSA PRIVATE KEY-----';
  const text = [
    'password=myBarePassword99',
    'token=bareTok_12345678',
    'API_KEY=bareApiKey_98765',
    'dbPassword=camelSecret42',
    '{"password": "jsonPassword88", "api_key": "jsonApiKey77", "token": "jsonToken66"}',
    pkcs8,
    rsa,
    'Open file:///Users/alice/top-secret/config.yaml and file:///C:/Users/alice/keys/app.pem',
    'Request https://api.example.com/v1/items?api_key=querySecret55&limit=10',
    'Safe: tokens: 5000, max_tokens=2048, flag=true, https://github.com/RaDiAlien/agy-context-monitor',
  ].join('\n');

  const res = redactHandoffText(text);
  for (const leak of [
    'myBarePassword99',
    'bareTok_12345678',
    'bareApiKey_98765',
    'camelSecret42',
    'jsonPassword88',
    'jsonApiKey77',
    'jsonToken66',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ',
    'MIIEpAIBAAKCAQEAxyz123',
    '/Users/alice/top-secret',
    'C:/Users/alice/keys',
    'querySecret55',
  ]) {
    assert.equal(res.markdown.includes(leak), false, `must redact ${leak}`);
  }
  assert.match(res.markdown, /file:\/\/\[PATH\]\/config\.yaml/);
  assert.match(res.markdown, /file:\/\/\[PATH\]\/app\.pem/);
  assert.match(res.markdown, /https:\/\/api\.example\.com\/v1\/items\?api_key=\[REDACTED:SECRET\]&limit=10/);
  assert.match(res.markdown, /https:\/\/github\.com\/RaDiAlien\/agy-context-monitor/);
  assert.match(res.markdown, /tokens: 5000/);
  assert.match(res.markdown, /max_tokens=2048/);
});

test('v1.6.1 P1: GET /api/handoff returns ZERO raw secrets; POST /api/handoff restores only requested IDs', async () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v17-handoff-'));
  let started;
  try {
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const convId = '11111111-aaaa-4111-8111-000000000001';
    const rawSecret = 'superSecretTokenValue999';
    const rawPath = '/Users/bob/private-app/src/index.mjs';
    mkConv(appData, convId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date().toISOString(), content: `<USER_REQUEST>\nSet password=${rawSecret} in ${rawPath}\n</USER_REQUEST>` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), input_tokens: 500, cache_read_tokens: 0, output_tokens: 100, tool_calls: [{ name: 'edit_file', args: { Path: rawPath } }] },
    ]);

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    started = await startServer({ port: 0, env });
    const base = `http://127.0.0.1:${started.port}`;
    const auth = { 'X-Sidecar-Token': started.token };

    // Default GET /api/handoff must NOT expose raw secret or segments anywhere in the JSON body!
    const getRes = await fetch(`${base}/api/handoff?conversationId=${convId}`, { headers: auth });
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.equal(getText.includes(rawSecret), false, 'GET /api/handoff body must never contain raw secrets');
    assert.equal(getText.includes('/Users/bob/private-app'), false, 'GET /api/handoff body must never contain raw paths');
    const getJson = JSON.parse(getText);
    assert.equal(getJson.segments, undefined);
    assert.ok(getJson.redaction.items.length >= 2);

    // POST /api/handoff requires auth & JSON
    assert.equal((await fetch(`${base}/api/handoff`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/api/handoff`, { method: 'POST', headers: { ...auth, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);

    // Selectively restore ONLY the path item -> raw path returns, secret STILL redacted!
    const pathItem = getJson.redaction.items.find((it) => it.category === 'path');
    assert.ok(pathItem);
    const postRes = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId, restoreIds: [pathItem.id] }),
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    assert.equal(postText.includes(rawPath), true);
    assert.equal(postText.includes(rawSecret), false, 'unrequested secrets must stay redacted on POST restore');
    assert.equal(JSON.parse(postText).segments, undefined);
  } finally {
    if (started) await new Promise((done) => started.server.close(done));
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v1.6.1 P1 & P2: honest health on write failure, post-install hook coverage, 3-state transcript handling, and standalone calibration.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-v17-health-'));
  try {
    // 1. Cache write failure (unowned non-empty PLUGIN_DATA refuses writes) must report
    // fileExists: false, calibrationSynced: false, overall: 'warning'
    const roApp = join(root, 'ro-app');
    const roPluginData = join(roApp, 'unowned_data');
    mkdirSync(roPluginData, { recursive: true });
    writeFileSync(join(roPluginData, 'foreign.txt'), 'not owned', 'utf8');
    const c1 = '22222222-aaaa-4111-8111-000000000001';
    mkConv(roApp, c1, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), model: 'gemini-4-carbon', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    clearTranscriptCaches();
    clearRollupCache();
    const roEnv = { ANTIGRAVITY_APP_DATA_DIR: roApp, PLUGIN_DATA: roPluginData };
    const roSvc = createDashboardService({ env: roEnv });
    const roHealth = JSON.parse(roSvc.getHealth().body);
    assert.equal(roHealth.cache.fileExists, false);
    assert.equal(roHealth.modelAttribution.calibrationSynced, false);
    assert.equal(roHealth.overall, 'warning');
    assert.ok(roHealth.issues.some((i) => i.code === 'cache_write_failed'));
    assert.ok(roHealth.issues.some((i) => i.code === 'calibration_unsynced'));

    // 2. Post-install hook coverage vs historical sessions + 3-state transcript (in-flight/unreadable never mis-archived) + calibration.json
    const appData = join(root, 'main-app');
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const timingsDir = join(pluginData, 'timings');
    ensurePrivateDataDirectory(pluginData);
    mkdirSync(timingsDir, { recursive: true, mode: 0o700 });

    const now = Date.now();
    const oldMs = now - 10 * 24 * 3600 * 1000;
    const installMs = now - 2 * 24 * 3600 * 1000;
    const recentMs = now - 60_000;

    // 2 pre-install user conversations (no timings)
    for (let i = 1; i <= 2; i++) {
      const id = `33333333-aaaa-4111-8111-00000000000${i}`;
      const f = mkConv(appData, id, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(oldMs).toISOString(), content: '<USER_REQUEST>\nold\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date(oldMs + 1000).toISOString(), model: 'claude-opus-5-5-high', input_tokens: 1000, cache_read_tokens: 300_000, output_tokens: 500 },
      ]);
      utimesSync(f, new Date(oldMs), new Date(oldMs));
    }
    // 3 post-install user conversations (2 covered, 1 missing -> 66.7% post-install coverage)
    const postIds = [1, 2, 3].map((i) => `33333333-bbbb-4111-8111-00000000000${i}`);
    for (const id of postIds) {
      mkConv(appData, id, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(recentMs).toISOString(), content: '<USER_REQUEST>\nnew\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date(recentMs + 1000).toISOString(), model: 'gemini-4-carbon', input_tokens: 2000, cache_read_tokens: 0, output_tokens: 300 },
      ]);
    }
    writeFileSync(join(timingsDir, `${postIds[0]}.jsonl`), `${JSON.stringify({ ts: installMs, event: 'start' })}\n`, { mode: 0o600 });
    writeFileSync(join(timingsDir, `${postIds[1]}.jsonl`), `${JSON.stringify({ ts: recentMs, event: 'start' })}\n`, { mode: 0o600 });

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    clearTranscriptCaches();
    clearRollupCache();
    const svc = createDashboardService({ env });
    const h1 = JSON.parse(svc.getHealth().body);
    assert.equal(h1.hooks.totalUserConversations, 5);
    assert.equal(h1.hooks.coveredUserConversations, 2);
    assert.equal(h1.hooks.postInstallUserConversations, 3);
    assert.equal(h1.hooks.postInstallCoveredConversations, 2);
    assert.equal(h1.hooks.postInstallCoveragePercent, 66.7);
    assert.ok(h1.issues.some((i) => i.code === 'hooks_low_coverage'));

    // Standalone tiny calibration.json exists with 0600 permissions and works even if usage-cache.json is removed!
    const calPath = resolveCalibrationPath(env);
    assert.equal(existsSync(calPath), true);
    assert.equal(statSync(calPath).mode & 0o777, 0o600);
    assert.ok(statSync(calPath).size < 4096);
    assert.equal(h1.modelAttribution.calibrationSynced, true);
    assert.equal(readCachedCalibration(env).learnedFloorByModelKey['claude-modern'], 301_500);

    // 3-state transcript test: truncate postIds[2] to simulate mid-write in-flight file -> MUST NOT archive to ledger!
    const targetFile = join(appData, 'brain', postIds[2], '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(targetFile, '{partial-json-mid-write', 'utf8');
    clearTranscriptCaches();
    clearRollupCache();
    const hInFlight = JSON.parse(svc.getHealth().body);
    assert.equal(hInFlight.omitted.inFlightTranscripts, 1);
    assert.equal(hInFlight.cache.ledgerEntries, 0, 'in-flight transcript must never be archived into deleted ledger');
    assert.equal(hInFlight.cache.cachedEntries, 5, 'prior cached summary retained while in-flight');

    // Backdate corrupt file >5s -> classified as unreadable, STILL never archived into ledger!
    const stale = new Date(Date.now() - 30_000);
    utimesSync(targetFile, stale, stale);
    clearTranscriptCaches();
    clearRollupCache();
    const hUnreadable = JSON.parse(svc.getHealth().body);
    assert.equal(hUnreadable.omitted.unreadableTranscripts, 1);
    assert.equal(hUnreadable.cache.ledgerEntries, 0, 'unreadable existing transcript must never be archived as deleted');

    // Actually delete postIds[2] -> NOW archived cleanly into ledger!
    rmSync(join(appData, 'brain', postIds[2]), { recursive: true, force: true });
    clearTranscriptCaches();
    clearRollupCache();
    const hDeleted = JSON.parse(svc.getHealth().body);
    assert.equal(hDeleted.cache.ledgerEntries, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v1.7.0: smart tiered compaction alerts (70/85/95%) + remaining turns forecast + daily usage budget hook reminder', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-v17-alerts-'));
  try {
    const appData = join(root, 'antigravity');
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const convId = '44444444-aaaa-4111-8111-000000000001';
    const now = Date.now();
    const iso = (sec) => new Date(now - 120_000 + sec * 1000).toISOString();

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    writePreferences({
      locale: 'en',
      alertThresholds: [70, 85, 95],
      dailyBudget: { enabled: true, metric: 'cost', limit: 10, warnPercent: 80 },
    }, env);

    // Argon window = 131,072. Start at ~72% (94,400 tokens) with growth across 3 turns so forecast computes remaining turns!
    const makeRows = (latestTotal) => [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>\nt1\n</USER_REQUEST><USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Argon (High).</USER_SETTINGS_CHANGE>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(2), input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(10), content: '<USER_REQUEST>\nt2\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(12), input_tokens: 30_000, cache_read_tokens: 30_000, output_tokens: 500 },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(20), content: '<USER_REQUEST>\nt3\n</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(22), input_tokens: 10_000, cache_read_tokens: latestTotal - 10_500, output_tokens: 500 },
    ];
    const transcriptPath = mkConv(appData, convId, makeRows(94_400));

    // Tier 70 fires once with turn forecast!
    const r70 = JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout);
    assert.equal(r70.injectSteps.length, 1);
    assert.match(r70.injectSteps[0].systemMessage.metadata.user_markdown, /72\.0%/);
    assert.match(r70.injectSteps[0].systemMessage.metadata.user_markdown, /turns|calls/);

    // Repeating at 74% must NOT fire again
    writeJsonl(transcriptPath, makeRows(97_000));
    assert.deepEqual(JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout), {});

    // Climbing to 87% (114,000) fires Tier 85 once!
    writeJsonl(transcriptPath, makeRows(114_000));
    const r85 = JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout);
    assert.match(r85.injectSteps[0].systemMessage.metadata.user_markdown, /87\.0%/);

    // Climbing to 96% (126,000) fires Tier 95 urgent alert once!
    writeJsonl(transcriptPath, makeRows(126_000));
    const r95 = JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout);
    assert.match(r95.injectSteps[0].systemMessage.metadata.user_markdown, /🚨/);
    assert.match(r95.injectSteps[0].systemMessage.metadata.user_markdown, /96\.1%/);

    // Daily budget reminder: add expensive session today pushing cost over $10 limit -> fires budget alert once!
    mkConv(appData, '44444444-aaaa-4111-8111-000000000002', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(30), content: '<USER_REQUEST>\nexp\n</USER_REQUEST>' },
      // 2.2M input on Claude Opus 5.5 = $11.00 (> $10 daily limit!)
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(31), model: 'claude-opus-5-5-high', input_tokens: 2_200_000, cache_read_tokens: 0, output_tokens: 1000 },
    ]);
    clearTranscriptCaches();
    clearRollupCache();
    const svc = createDashboardService({ env });
    const hist = JSON.parse(svc.getHistory({ range: '1' }).body);
    assert.equal(hist.dailyBudget.enabled, true);
    assert.equal(hist.dailyBudget.status, 'exceeded');
    assert.ok(hist.dailyBudget.percent >= 100);

    // Next hook invocation fires the 0-token daily budget exceeded notice once, and NOT on the subsequent call.
    const rBudget1 = JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout);
    assert.equal(rBudget1.injectSteps.length, 1);
    assert.match(rBudget1.injectSteps[0].systemMessage.metadata.user_markdown, /daily budget/i);

    const rBudget2 = JSON.parse(runHook(['post'], { conversationId: convId, hookEventName: 'PostInvocation', transcriptPath }, env).stdout);
    assert.deepEqual(rBudget2, {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v1.7.0: model performance comparison (TPS / P50 / P95 / cache) and context growth attribution (turns & tools)', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v17-analytics-'));
  try {
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const now = Date.now();
    const iso = (sec) => new Date(now - 300_000 + sec * 1000).toISOString();

    const convId = '55555555-aaaa-4111-8111-000000000001';
    const rows = [
      // Turn 1: Opus step takes 4s (400 tok -> 100 tok/s), read_file returns ~1000 est tokens
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>\nInspect codebase\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(1), model: 'claude-opus-5-5-high', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 400, tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.mjs' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(5), content: `${header(iso(1), iso(5))}${'x'.repeat(3900)}` },
      // Turn 2: Opus step takes 10s (600 tok -> 60 tok/s), run_command returns ~2000 est tokens
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(20), content: '<USER_REQUEST>\nRun tests\n</USER_REQUEST>' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(21), model: 'claude-opus-5-5-high', input_tokens: 15_000, cache_read_tokens: 5000, output_tokens: 600, tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(31), content: `${header(iso(21), iso(31))}${'y'.repeat(7800)}` },
      // Turn 3: Argon step takes 2s (400 tok -> 200 tok/s)
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>\nSummarize\n</USER_REQUEST>' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(51), model: 'gemini-4-argon-high', input_tokens: 2000, cache_read_tokens: 18_000, output_tokens: 400, tool_calls: [{ name: 'read_file', args: { Path: '/repo/b.mjs' } }] },
      { step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(53), content: `${header(iso(51), iso(53))}${'z'.repeat(1950)}` },
    ];
    const file = mkConv(appData, convId, rows, { full: rows });

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    clearTranscriptCaches();
    clearInsightsCache();
    clearRollupCache();

    // 1. Model Performance Comparison
    const rollup = computeUsageRollup({ env, nowMs: now, rangeDays: 7 });
    const opusPerf = rollup.range.modelPerf.find((m) => m.model === 'Claude Opus 5.5 (High)');
    const argonPerf = rollup.range.modelPerf.find((m) => m.model === 'Gemini 4 Argon (High)');
    assert.ok(opusPerf && argonPerf);
    assert.equal(opusPerf.measuredSteps, 2);
    // (400 + 600) / (4 + 10) = 71.4 tok/s
    assert.equal(opusPerf.weightedTps, 71.4);
    assert.equal(opusPerf.medianLatencySec, 7);
    assert.ok(opusPerf.p95LatencySec >= 9.5);
    assert.equal(argonPerf.weightedTps, 200);
    assert.equal(argonPerf.medianLatencySec, 2);
    assert.equal(argonPerf.cacheHitRate, 90);

    // 2. Context Growth Attribution
    const svc = createDashboardService({ env });
    const metrics = JSON.parse(svc.getMetrics({ conversationId: convId }).body);
    const growth = metrics.insights.growth;
    assert.ok(growth);
    assert.equal(growth.turns.length, 3);
    assert.equal(growth.turns[0].deltaTokens, 5400); // 5000 + 400
    assert.equal(growth.turns[1].deltaTokens, 15200); // 20600 - 5400
    assert.equal(growth.turns[1].topTools[0].name, 'run_command');
    assert.equal(growth.topTools[0].name, 'run_command', 'run_command consumed the most context in cycle');
    assert.equal(growth.topTools[1].name, 'read_file');

    // Direct helper check & zero verbatim text retention
    const ins = readConversationInsights(file);
    assert.equal(JSON.stringify(ins).includes('Inspect codebase'), false);
    assert.ok(buildContextGrowthAttribution(ins, metrics.steps, metrics.checkpoints).turns.length === 3);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v1.7.0: Privacy Mode enforces server-side masking of titles, workspaces, hogs, rules, and locks handoff redaction', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v17-privacy-'));
  try {
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const timingsDir = join(pluginData, 'timings');
    ensurePrivateDataDirectory(pluginData);
    mkdirSync(timingsDir, { recursive: true, mode: 0o700 });

    const convId = '66666666-aaaa-4111-8111-000000000001';
    const nowIso = new Date().toISOString();
    const secretTitle = 'TOP_SECRET_PROJECT_LAUNCH';
    const secretWs = 'secret-billing-repo';
    const secretFile = '/Users/alice/secret-billing-repo/vault.mjs';

    mkConv(appData, convId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: `<USER_REQUEST>\n${secretTitle}\npassword=mySecret999\n</USER_REQUEST>` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4-carbon', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200, tool_calls: [{ name: 'read_file', args: { Path: secretFile } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'x'.repeat(2000) },
    ]);
    writeFileSync(join(timingsDir, `${convId}.jsonl`), `${JSON.stringify({ ts: Date.now(), event: 'pre', ws: secretWs })}\n`, { mode: 0o600 });

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    writePreferences({ showConversationTitles: true, privacyMode: true, locale: 'en' }, env);

    clearTranscriptCaches();
    clearInsightsCache();
    clearRollupCache();
    const svc = createDashboardService({ env });

    const metricsBody = svc.getMetrics({ conversationId: convId }).body;
    assert.equal(metricsBody.includes(secretTitle), false);
    assert.equal(metricsBody.includes(secretWs), false);
    assert.equal(metricsBody.includes('vault.mjs'), false);
    const metrics = JSON.parse(metricsBody);
    assert.equal(metrics.title, null);
    assert.equal(metrics.workspace, 'Workspace (hidden)');

    const convsBody = svc.getConversations().body;
    assert.equal(convsBody.includes(secretTitle), false);
    assert.equal(convsBody.includes(secretWs), false);
    assert.equal(JSON.parse(convsBody).conversations[0].workspace, 'Project 1');

    const histBody = svc.getHistory({ range: '7' }).body;
    assert.equal(histBody.includes(secretTitle), false);
    assert.equal(histBody.includes(secretWs), false);
    assert.equal(JSON.parse(histBody).range.byWorkspace[0].workspace, 'Project 1');

    // Handoff GET stays locked & redacted; POST restore is refused with 403 while Privacy Mode is on!
    const handoffGet = JSON.parse(svc.getHandoff({ conversationId: convId }).body);
    assert.equal(handoffGet.privacyLocked, true);
    assert.equal(handoffGet.markdown.includes('mySecret999'), false);
    assert.equal(handoffGet.markdown.includes(secretWs), false);

    const handoffRestore = svc.restoreHandoff({ conversationId: convId, restoreIds: ['r1'] });
    assert.equal(handoffRestore.status, 403);
    assert.deepEqual(JSON.parse(handoffRestore.body), { error: 'privacy_mode_active' });

    // Validate preference sanitization for v8 fields
    const bad = sanitizePreferences({
      privacyMode: 'yes',
      alertThresholds: [10, 120, 'bad'],
      dailyBudget: { enabled: 'yes', metric: 'gold', limit: -5, warnPercent: 20 },
    });
    assert.equal(bad.privacyMode, false);
    assert.deepEqual(bad.alertThresholds, [70, 85, 95]);
    assert.deepEqual(bad.dailyBudget, { enabled: false, metric: 'cost', limit: 20, warnPercent: 80 });
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});
