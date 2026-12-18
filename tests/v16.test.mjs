import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearHostTitlesCache, fetchHostConversationTitles } from '../sidecars/dashboard/lib/conversations-api.mjs';
import { buildHandoffBrief, clearInsightsCache, readConversationHandoff, readConversationInsights } from '../sidecars/dashboard/lib/insights.mjs';
import { resolveAllAppDataRoots } from '../sidecars/dashboard/lib/paths.mjs';
import { sanitizePreferences, writePreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import { applyRedactionSelections, redactHandoffText } from '../sidecars/dashboard/lib/redaction.mjs';
import { ensurePrivateDataDirectory, hardenTimingsPermissions } from '../sidecars/dashboard/lib/storage.mjs';
import { clearTranscriptCaches, readConversationHeader } from '../sidecars/dashboard/lib/transcript.mjs';
import { clearRollupCache, computeUsageRollup, readCachedCalibration } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { createDashboardService } from '../sidecars/dashboard/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

const writeJsonl = (file, rows) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

function mkConv(appData, id, rows) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript.jsonl');
  writeJsonl(file, rows);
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

test('P0: hook context alert shares cross-session calibration with dashboard (no false 85% alerts)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-v16-cal-'));
  try {
    const appData = join(root, 'antigravity');
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const bigConv = '11111111-1111-4111-8111-000000000001';
    const curConv = '11111111-1111-4111-8111-000000000002';
    const now = Date.now();
    const t = (sec) => new Date(now - 60_000 + sec * 1000).toISOString();

    // Session A: Claude Opus 5.5 ran up to 320K tokens without compacting -> promotes learned floor to 524,288.
    mkConv(appData, bigConv, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: t(0), content: '<USER_REQUEST>\nbig\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: t(1), model: 'claude-opus-5-5-high', input_tokens: 10_000, cache_read_tokens: 309_000, output_tokens: 1_000 },
    ]);

    // Session B: Claude Opus 5.5 at 180K tokens (90% of nominal 200K, but only 34.3% of calibrated 524,288!).
    const curTranscript = mkConv(appData, curConv, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: t(10), content: '<USER_REQUEST>\ncur\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: t(11), model: 'claude-opus-5-5-high', input_tokens: 10_000, cache_read_tokens: 169_000, output_tokens: 1_000 },
    ]);

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    clearTranscriptCaches();
    clearRollupCache();

    // Dashboard computes metrics and persists v8 calibration into usage-cache.json
    const service = createDashboardService({ env });
    const dashMetrics = JSON.parse(service.getMetrics({ conversationId: curConv }).body);
    assert.equal(dashMetrics.context.totalTokens, 524_288);
    assert.ok(dashMetrics.context.usedPercent < 40);

    const cachedCal = readCachedCalibration(env);
    assert.equal(cachedCal.learnedFloorByModelKey['claude-modern'], 320_000);

    // Hook must read shared calibration and NOT emit a false 85% alert!
    const hookRes1 = runHook(['post'], {
      conversationId: curConv,
      hookEventName: 'PostInvocation',
      transcriptPath: curTranscript,
    }, { PLUGIN_DATA: pluginData, ANTIGRAVITY_APP_DATA_DIR: appData });
    assert.equal(hookRes1.status, 0);
    assert.deepEqual(JSON.parse(hookRes1.stdout), {}, 'hook uses learned 512K window and does not falsely alert at 180K');

    // Now grow Session B to 455K / 524,288 = 86.8% (>= 85%) -> hook MUST alert with the calibrated percentage.
    writeJsonl(curTranscript, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: t(10), content: '<USER_REQUEST>\ncur\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: t(11), model: 'claude-opus-5-5-high', input_tokens: 15_000, cache_read_tokens: 438_000, output_tokens: 2_000 },
    ]);
    const hookRes2 = runHook(['post'], {
      conversationId: curConv,
      hookEventName: 'PostInvocation',
      transcriptPath: curTranscript,
    }, { PLUGIN_DATA: pluginData, ANTIGRAVITY_APP_DATA_DIR: appData });
    assert.equal(hookRes2.status, 0);
    const out2 = JSON.parse(hookRes2.stdout);
    assert.equal(Array.isArray(out2.injectSteps), true);
    assert.match(out2.injectSteps[0].systemMessage.metadata.user_markdown, /86\.8%/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0: hourly range attributes & prices multi-model sessions accurately and matches daily totals', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v16-hourly-'));
  try {
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const convId = '22222222-1111-4111-8111-000000000001';
    // Same UTC+8 day (`2026-12-18`), mixing expensive Claude Opus 5.5 and cheap Gemini 4 Argon.
    const h1 = '2026-12-18T02:10:00Z'; // 10:10 UTC+8
    const h2a = '2026-12-18T03:05:00Z'; // 11:05 UTC+8
    const h2b = '2026-12-18T03:45:00Z'; // 11:45 UTC+8 (same hour, switched model!)

    mkConv(appData, convId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: h1, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      // 1M input + 200K output on Claude Opus 5.5 = $5.00 + $5.00 = $10.00
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: h1, model: 'claude-opus-5-5-high', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 200_000 },
      // Same session switches to Gemini 4 Argon in next hour, plus one more Opus call in that hour
      // Opus: 500K input + 100K output = $2.50 + $2.50 = $5.00
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: h2a, model: 'claude-opus-5-5-high', input_tokens: 500_000, cache_read_tokens: 0, output_tokens: 100_000 },
      // Argon: 1M input + 200K output = $0.30 + $0.50 = $0.80 (becomes conv.model!)
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: h2b, model: 'gemini-4-argon-high', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 200_000 },
    ]);

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    clearTranscriptCaches();
    clearRollupCache();
    const nowMs = Date.parse('2026-12-18T06:00:00Z'); // 14:00 UTC+8 same day
    const rollup = computeUsageRollup({ env, nowMs, rangeDays: 1 });

    // Expected total: $10.00 + $5.00 + $0.80 = $15.80
    assert.equal(rollup.range.totals.estimatedCostUsd, 15.8);
    const hourlyCostSum = Number(rollup.range.series.reduce((a, s) => a + s.estimatedCostUsd, 0).toFixed(4));
    assert.equal(hourlyCostSum, rollup.range.totals.estimatedCostUsd, 'sum of hourly costs must match daily total');

    const slot10 = rollup.range.series.find((s) => s.key === '2026-12-18T10');
    const slot11 = rollup.range.series.find((s) => s.key === '2026-12-18T11');
    assert.equal(slot10.estimatedCostUsd, 10);
    assert.equal(slot10.models['Claude Opus 5.5 (High)'].input, 1_000_000);
    assert.equal(slot10.models['Gemini 4 Argon (High)'], undefined);
    assert.equal(slot11.estimatedCostUsd, 5.8);
    assert.equal(slot11.models['Claude Opus 5.5 (High)'].input, 500_000);
    assert.equal(slot11.models['Gemini 4 Argon (High)'].input, 1_000_000);

    // Verify v7 -> v8 cache upgrade preserves sanitized numeric ledger while rebuilding files.
    const cachePath = join(pluginData, 'usage-cache.json');
    const archivedId = '22222222-1111-4111-8111-000000000099';
    writeFileSync(cachePath, JSON.stringify({
      version: 7,
      files: {},
      ledger: {
        [archivedId]: {
          kind: 'user',
          model: 'Gemini 4 Argon (High)',
          surface: 'desktop',
          updatedAtMs: Date.parse(h1),
          archivedAtMs: Date.parse(h1),
          dailyBuckets: { '2026-12-18': { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, steps: 1 } },
          dailyModelBuckets: { '2026-12-18': { 'Gemini 4 Argon (High)': { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, steps: 1 } } },
          hourlyBuckets: { '2026-12-18T10': { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, steps: 1 } },
        },
      },
    }), 'utf8');
    clearRollupCache();
    const migrated = computeUsageRollup({ env, nowMs, rangeDays: 1 });
    assert.equal(migrated.diagnostics.cacheStatus, 'upgraded');
    assert.equal(migrated.range.ledgerConversations, 1);
    assert.equal(migrated.range.totals.estimatedCostUsd, 16.1); // 15.80 + 0.30
    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'));
    assert.equal(persisted.version, 10);
    assert.ok(persisted.ledger[archivedId]);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('P1: host ANTIGRAVITY_APP_DATA_DIR discovers sibling CLI/IDE roots, and enabledSurfaces toggles without archiving', () => {
  const geminiRoot = mkdtempSync(join(tmpdir(), 'agy-v16-surfaces-'));
  try {
    const desktopDir = join(geminiRoot, 'antigravity');
    const cliDir = join(geminiRoot, 'antigravity-cli');
    const pluginData = join(desktopDir, 'plugin_data', 'agy-context-monitor');
    const now = new Date().toISOString();

    const deskId = '33333333-1111-4111-8111-000000000001';
    const cliId = '33333333-1111-4111-8111-000000000002';
    mkConv(desktopDir, deskId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>\ndesk\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: now, model: 'gemini-4-carbon', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200 },
    ]);
    mkConv(cliDir, cliId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>\ncli\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: now, model: 'gemini-4-carbon', input_tokens: 4000, cache_read_tokens: 0, output_tokens: 500 },
    ]);

    // Production host env sets ANTIGRAVITY_APP_DATA_DIR without ANTIGRAVITY_GEMINI_ROOT!
    const env = { ANTIGRAVITY_APP_DATA_DIR: desktopDir, PLUGIN_DATA: pluginData };
    const roots = resolveAllAppDataRoots(env);
    assert.deepEqual(roots.map((r) => r.surface).sort(), ['cli', 'desktop']);

    clearTranscriptCaches();
    clearRollupCache();
    const service = createDashboardService({ env });
    const allConvs = JSON.parse(service.getConversations().body);
    assert.equal(allConvs.conversations.length, 2);
    assert.equal(allConvs.sources.find((s) => s.surface === 'cli').totalConversations, 1);

    // Disable CLI via preferences: CLI sessions excluded from stats/list, NOT archived into ledger.
    const updatedPrefs = writePreferences({ enabledSurfaces: { cli: false } }, env);
    assert.deepEqual(updatedPrefs.enabledSurfaces, { desktop: true, ide: true, cli: false });
    assert.deepEqual(sanitizePreferences({ enabledSurfaces: { cli: 'nope', ide: false } }).enabledSurfaces, {
      desktop: true,
      ide: false,
      cli: true,
    });

    const filteredConvs = JSON.parse(service.getConversations().body);
    assert.equal(filteredConvs.conversations.length, 1);
    assert.equal(filteredConvs.conversations[0].surface, 'desktop');

    const health = JSON.parse(service.getHealth().body);
    assert.equal(health.omitted.excludedSessions, 1);
    assert.ok(health.issues.some((i) => i.code === 'surface_excluded'));
    assert.equal(health.cache.ledgerEntries, 0, 'disabling a surface must never archive its sessions as deleted');

    // Re-enable CLI: immediately returns both sessions.
    writePreferences({ enabledSurfaces: { cli: true } }, env);
    const restored = JSON.parse(service.getConversations().body);
    assert.equal(restored.conversations.length, 2);
  } finally {
    rmSync(geminiRoot, { recursive: true, force: true });
  }
});

test('P1: skill query.mjs fixes --steps 0 and scopes --history to requested range (default 30d) + --health', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v16-skill-'));
  try {
    const pluginData = join(appData, 'plugin_data', 'agy-context-monitor');
    const recentId = '44444444-1111-4111-8111-000000000001';
    const oldId = '44444444-1111-4111-8111-000000000002';
    const recentIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const oldIso = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();

    mkConv(appData, recentId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: recentIso, content: '<USER_REQUEST>\nrecent\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: recentIso, model: 'gemini-4-carbon', input_tokens: 2000, cache_read_tokens: 0, output_tokens: 500 },
    ]);
    mkConv(appData, oldId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: oldIso, content: '<USER_REQUEST>\nold\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: oldIso, model: 'claude-opus-5-5-high', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 10_000 },
    ]);

    const env = { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    const run30 = spawnSync(
      'node',
      [join(PLUGIN_ROOT, 'skills/context-monitor/scripts/query.mjs'), '--conversation', recentId, '--steps', '0', '--history', '--health'],
      { encoding: 'utf8', env }
    );
    assert.equal(run30.status, 0);
    const json30 = JSON.parse(run30.stdout);
    assert.deepEqual(json30.session.recentSteps, [], '--steps 0 must return empty array, not all steps');
    assert.equal(json30.history.rangeDays, 30);
    assert.equal(json30.history.totals.freshTokens, 2500, '30d history must exclude 45-day-old session');
    assert.equal(json30.history.allTimeTotals.freshTokens, 62500);
    assert.equal(json30.health.cache.version, 10);

    const run90 = spawnSync(
      'node',
      [join(PLUGIN_ROOT, 'skills/context-monitor/scripts/query.mjs'), '--conversation', recentId, '--steps=1', '--history', '--range=90'],
      { encoding: 'utf8', env }
    );
    assert.equal(run90.status, 0);
    const json90 = JSON.parse(run90.stdout);
    assert.equal(json90.session.recentSteps.length, 1);
    assert.equal(json90.history.rangeDays, 90);
    assert.equal(json90.history.totals.freshTokens, 62500, '--range=90 includes the 45-day-old session');
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('Privacy & Security: handoff auto-redaction, per-item opt-out, and zero verbatim caching on polling', () => {
  const secretKey = 'AIzaSyFakeSecretKeyValue1234567890abcd';
  const ghToken = 'ghp_1234567890abcdefghijklmnopQRST';
  const bearerTok = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345678';
  const absPath = '/Users/alice/top-secret-repo/src/auth.mjs';
  const dbUrl = 'postgres://admin:superSecretPass@db.internal:5432/app';

  const sample = [
    `Key: ${secretKey}`,
    `Token: ${ghToken}`,
    `Auth: Bearer ${bearerTok}`,
    `DB: ${dbUrl}`,
    `Cmd: curl -u ops:cliPass99 -H "Authorization: Bearer ${bearerTok}" --token myCliToken123 https://github.com/RaDiAlien/agy-context-monitor`,
    'Safe cmd: mkdir -p dist && npm test',
    `File: \`${absPath}\``,
    'Win: C:\\Users\\alice\\secrets\\prod.env',
  ].join('\n');

  const res = redactHandoffText(sample);
  assert.equal(res.markdown.includes(secretKey), false);
  assert.equal(res.markdown.includes(ghToken), false);
  assert.equal(res.markdown.includes(bearerTok), false);
  assert.equal(res.markdown.includes('superSecretPass'), false);
  assert.equal(res.markdown.includes('cliPass99'), false);
  assert.equal(res.markdown.includes('myCliToken123'), false);
  assert.equal(res.markdown.includes('/Users/alice/top-secret-repo'), false);
  assert.equal(res.markdown.includes('C:\\Users\\alice'), false);
  assert.match(res.markdown, /\[PATH\]\/auth\.mjs/);
  assert.match(res.markdown, /\[PATH\]\/prod\.env/);
  assert.match(res.markdown, /https:\/\/github\.com\/RaDiAlien\/agy-context-monitor/, 'normal URLs stay intact');
  assert.match(res.markdown, /mkdir -p dist && npm test/, 'normal commands stay intact');

  // Previews must never expose full secret credentials
  for (const item of res.redaction.items) {
    assert.equal(item.preview.includes(secretKey), false);
    assert.equal(item.preview.includes(ghToken), false);
    assert.equal(item.preview.includes('superSecretPass'), false);
  }

  // Selectively restoring one path item keeps all secrets redacted while restoring only that path
  const pathItem = res.redaction.items.find((it) => it.category === 'path' && it.replacement === '[PATH]/auth.mjs');
  assert.ok(pathItem);
  const partiallyRestored = applyRedactionSelections(res.segments, [pathItem.id]);
  assert.equal(partiallyRestored.includes(absPath), true);
  assert.equal(partiallyRestored.includes(secretKey), false);
  assert.equal(partiallyRestored.includes(ghToken), false);

  // Verify normal polling (`readConversationInsights`) retains zero verbatim user text while `readConversationHandoff` extracts on demand
  const appData = mkdtempSync(join(tmpdir(), 'agy-v16-handoff-'));
  try {
    const convId = '55555555-1111-4111-8111-000000000001';
    const file = mkConv(appData, convId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date().toISOString(), content: `<USER_REQUEST>\nPlease rotate ${secretKey} in ${absPath}\n</USER_REQUEST>` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), input_tokens: 500, cache_read_tokens: 0, output_tokens: 100, tool_calls: [{ name: 'edit_file', args: { Path: absPath } }] },
    ]);
    clearInsightsCache();
    const ins = readConversationInsights(file);
    assert.equal(ins.handoff, undefined);
    assert.equal(JSON.stringify(ins).includes(secretKey), false);
    assert.equal(JSON.stringify(ins).includes('top-secret-repo'), false);

    const onDemand = readConversationHandoff(file);
    const brief = buildHandoffBrief(onDemand, { conversationId: convId }, { zh: true });
    assert.equal(brief.markdown.includes(secretKey), false);
    assert.equal(brief.markdown.includes('top-secret-repo'), false);
    assert.ok(brief.redaction.total >= 2);
    assert.equal(brief.segments, undefined, 'default handoff brief omits raw segments');
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('Security: legacy 0644 timing files migrate to 0600, symlinks untouched, and host title fetch rejects redirects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-v16-sec-'));
  try {
    const pluginData = join(dir, 'plugin_data', 'agy-context-monitor');
    ensurePrivateDataDirectory(pluginData);
    const timingsDir = join(pluginData, 'timings');
    mkdirSync(timingsDir, { recursive: true, mode: 0o700 });

    const convId = '66666666-1111-4111-8111-000000000001';
    const legacyFile = join(timingsDir, `${convId}.jsonl`);
    writeFileSync(legacyFile, `${JSON.stringify({ ts: Date.now(), event: 'start' })}\n`, { mode: 0o644 });
    chmodSync(legacyFile, 0o644);
    assert.equal(statSync(legacyFile).mode & 0o777, 0o644);

    // Symlink in timings dir must be skipped and target permissions untouched.
    const externalFile = join(dir, 'outside.jsonl');
    writeFileSync(externalFile, 'outside\n', { mode: 0o644 });
    chmodSync(externalFile, 0o644);
    symlinkSync(externalFile, join(timingsDir, '77777777-1111-4111-8111-000000000001.jsonl'));

    const env = { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: pluginData };
    const service = createDashboardService({ env });
    assert.equal(statSync(legacyFile).mode & 0o777, 0o600, 'legacy 0644 timing file migrated to 0600');
    assert.equal(statSync(externalFile).mode & 0o777, 0o644, 'symlink target must never be chmodded');

    const health = JSON.parse(service.getHealth().body);
    assert.equal(health.hooks.insecurePermissionFiles, 0);
    assert.equal(health.hooks.migratedPermissionFiles, 1);
    assert.equal(hardenTimingsPermissions(timingsDir).hardened, 0, 'idempotent after migration');

    // Authenticated host title fetch must NOT follow 302 redirects (protects CSRF token).
    let trapHits = 0;
    const trapServer = createServer((_req, res) => {
      trapHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
    await new Promise((done) => trapServer.listen(0, '127.0.0.1', done));
    const trapPort = trapServer.address().port;

    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/steal` });
      res.end();
    });
    await new Promise((done) => redirectServer.listen(0, '127.0.0.1', done));
    const redirectPort = redirectServer.address().port;

    try {
      clearHostTitlesCache();
      const map = await fetchHostConversationTitles({
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${redirectPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token',
      }, { force: true });
      assert.equal(map.size, 0);
      assert.equal(trapHits, 0, 'CSRF-authenticated request must never follow redirects');
    } finally {
      await new Promise((done) => redirectServer.close(done));
      await new Promise((done) => trapServer.close(done));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 & Health: >128 headers stay cached without thrashing, and corrupt cache / unreadable files surface in health', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-v16-perf-'));
  try {
    const pluginData = join(dir, 'plugin_data', 'agy-context-monitor');
    const now = new Date().toISOString();
    clearTranscriptCaches();
    clearRollupCache();

    // Create 140 tiny conversations (> old 128 headerCache limit) to verify zero LRU thrashing.
    for (let i = 0; i < 140; i++) {
      const id = `88888888-1111-4111-8111-${String(i).padStart(12, '0')}`;
      mkConv(dir, id, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: `<USER_REQUEST>\nSession ${i}\n</USER_REQUEST>` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: now, model: 'gemini-4-carbon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 },
      ]);
    }
    // Add one stale unreadable/corrupt transcript (mtime > 5s ago so it is classified unreadable, not in-flight)
    const brokenId = '88888888-1111-4111-8111-999999999999';
    const brokenDir = join(dir, 'brain', brokenId, '.system_generated', 'logs');
    mkdirSync(brokenDir, { recursive: true });
    const brokenFile = join(brokenDir, 'transcript.jsonl');
    writeFileSync(brokenFile, '{corrupt json line\n', 'utf8');
    const past = new Date(Date.now() - 60_000);
    utimesSync(brokenFile, past, past);

    ensurePrivateDataDirectory(pluginData);
    writeFileSync(join(pluginData, 'usage-cache.json'), '{not-valid-json', 'utf8');

    const env = { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: pluginData };
    const service = createDashboardService({ env });
    const health = JSON.parse(service.getHealth().body);
    assert.equal(health.overall, 'warning');
    assert.equal(health.omitted.unreadableTranscripts, 1);
    assert.equal(health.cache.status, 'corrupt');
    assert.ok(health.issues.some((i) => i.code === 'unreadable_transcripts'));
    assert.ok(health.issues.some((i) => i.code === 'cache_corrupt'));

    // Second rollup reads rebuilt v8 cache cleanly and header lookup stays cached for all 140 conversations.
    const r1 = computeUsageRollup({ env, withHeaders: true });
    assert.equal(r1.conversations.length, 140);
    assert.equal(r1.diagnostics.cacheStatus, 'ok');
    const firstFile = join(dir, 'brain', '88888888-1111-4111-8111-000000000000', '.system_generated', 'logs', 'transcript.jsonl');
    assert.equal(readConversationHeader(firstFile, statSync(firstFile)).title, 'Session 0');
    // Untitled call right after titled call must NOT inherit titles from cached base rollup.
    const rUntitled = computeUsageRollup({ env, withHeaders: false });
    assert.equal(rUntitled.conversations[0].title, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
