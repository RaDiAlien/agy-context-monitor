import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCompositionBreakdown, clearCompositionCache, estimateTextTokens, readContextComposition } from '../sidecars/dashboard/lib/composition.mjs';
import { clearHostTitlesCache, fetchHostConversationTitles, isLoopbackAddress } from '../sidecars/dashboard/lib/conversations-api.mjs';
import { resolveContextCapacity } from '../sidecars/dashboard/lib/models.mjs';
import { clearTranscriptCaches, readConversationTranscript } from '../sidecars/dashboard/lib/transcript.mjs';
import { computeUsageRollup } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { computeConversationMetrics } from '../sidecars/dashboard/lib/metrics.mjs';
import { listPagePaths, startServer } from '../sidecars/dashboard/main.mjs';
import { buildBundle } from '../scripts/build-ui.mjs';

const iso = (sec) => new Date(Date.parse('2026-11-15T10:00:00Z') + sec * 1000).toISOString();
const writeJsonl = (file, rows) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

function mkConversation(appData, id, rows, { full = null } = {}) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeJsonl(join(logs, 'transcript.jsonl'), rows);
  if (full) writeJsonl(join(logs, 'transcript_full.jsonl'), full);
  return join(logs, 'transcript.jsonl');
}

test('token estimate handles prose, JSON and CJK', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.ok(Math.abs(estimateTextTokens('a'.repeat(390)) - 100) <= 1);
  assert.ok(estimateTextTokens('{"a":[1,2],"b":{"c":"d"}}'.repeat(20)) > estimateTextTokens('x'.repeat(500)));
  assert.equal(estimateTextTokens('上下文窗口'), 4);
});

test('composition counts only the context since the latest checkpoint and keeps no text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-comp-'));
  try {
    const SECRET = 'SECRET_COMPOSITION_TEXT';
    const rows = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `${SECRET} ${'old '.repeat(400)}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'x'.repeat(4000), thinking: 'y'.repeat(4000) },
      { step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', content: 'summary', output_tokens: 1500 },
      { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'u'.repeat(390) },
      { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'a'.repeat(390), thinking: 't'.repeat(780), tool_calls: [{ name: 'view_file', args: { Path: '/x' } }] },
      { step_index: 5, type: 'GENERIC', source: 'MODEL', content: 'r'.repeat(3900) },
      { step_index: 6, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 's'.repeat(390) },
    ];
    const file = mkConversation(dir, 'aaaaaaaa-0000-4000-8000-000000000001', rows.map((r) => ({ ...r, content: r.type === 'GENERIC' ? 'short' : r.content })), { full: rows });
    clearCompositionCache();
    const raw = readContextComposition(file);
    assert.equal(raw.source, 'full');
    assert.equal(raw.sinceStepIndex, 2);
    assert.equal(raw.categories.checkpointSummary, 1500);
    assert.ok(raw.categories.toolResults >= 1000, 'uses transcript_full for tool output size');
    assert.ok(raw.categories.thinking >= 200 && raw.categories.thinking < 260, 'thinking only for current turn');
    assert.equal(JSON.stringify(raw).includes(SECRET), false);

    const breakdown = buildCompositionBreakdown(raw, { usedTokens: raw.conversationTokens + 10_000 });
    const residual = breakdown.items.find((i) => i.key === 'systemAndTools');
    assert.equal(residual.tokens, 10_000);
    assert.equal(breakdown.items.reduce((a, i) => a + i.tokens, 0), breakdown.totalTokens);

    const over = buildCompositionBreakdown(raw, { usedTokens: Math.floor(raw.conversationTokens / 2) });
    assert.equal(over.overEstimated, true);
    assert.equal(over.items.find((i) => i.key === 'systemAndTools').tokens, 0);

    const compacted = buildCompositionBreakdown(raw, { usedTokens: 1500, justCompacted: true });
    assert.equal(compacted.items.find((i) => i.key === 'checkpointSummary').tokens, 1500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('learned floor raises the window when another session outgrew it without compacting', () => {
  const base = resolveContextCapacity('Claude Opus 5.5 (High)');
  assert.equal(base.capacityTokens, 200_000);
  const floored = resolveContextCapacity('Claude Opus 5.5 (High)', 'auto', { observedFloorTokens: 324_406 });
  assert.equal(floored.capacityTokens, 524_288);
  assert.equal(floored.source, 'observed-floor');
  // Within tolerance (<= 3% over) does not promote; manual presets always win.
  assert.equal(resolveContextCapacity('Claude Opus 5.5 (High)', 'auto', { observedFloorTokens: 205_000 }).capacityTokens, 200_000);
  assert.equal(resolveContextCapacity('Claude Opus 5.5 (High)', '200k', { observedFloorTokens: 324_406 }).capacityTokens, 200_000);
});

test('per-step model field is authoritative and feeds the learned floor + range rollup', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-v13-'));
  try {
    const big = '11111111-1111-4111-8111-111111111111';
    const small = '22222222-2222-4222-8222-222222222222';
    mkConversation(appData, big, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(1), model: 'claude-opus-5-5-high', input_tokens: 4000, cache_read_tokens: 300_000, output_tokens: 1000 },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(3600), model: 'gemini-flash-worker-agy', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
    ]);
    mkConversation(appData, small, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(7200), content: '<USER_REQUEST>\nq\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(7201), model: 'claude-opus-5-5-high', input_tokens: 2000, cache_read_tokens: 48_000, output_tokens: 500 },
    ]);
    clearTranscriptCaches();
    const parsed = readConversationTranscript(join(appData, 'brain', big, '.system_generated', 'logs', 'transcript.jsonl'));
    const planners = parsed.steps.filter((s) => s.type === 'PLANNER_RESPONSE');
    assert.equal(planners[0].inferredModel, 'Claude Opus 5.5 (High)');
    assert.equal(planners[1].inferredModel, 'Claude Opus 5.5 (High)', 'internal worker ids never replace the model');

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'plugin_data', 'agy-context-monitor') };
    const nowMs = Date.parse(iso(7300));
    const rollup = computeUsageRollup({ env, nowMs, persistCache: true, rangeDays: 7 });
    assert.equal(rollup.calibration.learnedFloorByModelKey['claude-modern'], 305_000);
    const smallConv = rollup.conversations.find((c) => c.conversationId === small);
    assert.equal(smallConv.capacityTokens, 524_288);
    assert.equal(smallConv.contextPercent, Number(((50_500 / 524_288) * 100).toFixed(1)));

    assert.equal(rollup.range.days, 7);
    assert.equal(rollup.range.series.length, 7);
    assert.equal(rollup.range.totals.steps, 3);
    assert.equal(rollup.range.byModel[0].model, 'Claude Opus 5.5 (High)');
    assert.equal(rollup.range.sessions.length, 2);
    assert.equal(rollup.heatmap.length, 182);
    assert.equal(rollup.heatmap.at(-1).steps, 3);

    const today = computeUsageRollup({ env, nowMs, persistCache: true, rangeDays: 1 });
    assert.equal(today.range.granularity, 'hour');
    assert.equal(today.range.series.length, 24);
    assert.equal(today.range.series.reduce((a, s) => a + s.steps, 0), 3);
    assert.equal(computeUsageRollup({ env, nowMs, persistCache: false, rangeDays: 5 }).range, undefined);

    // Metrics for the small conversation use the learned floor, report per-step cost and pressure.
    const metrics = computeConversationMetrics({
      conversationId: small,
      transcript: readConversationTranscript(join(appData, 'brain', small, '.system_generated', 'logs', 'transcript.jsonl')),
      timings: { exists: false, windows: [] },
      calibration: rollup.calibration,
    });
    assert.equal(metrics.model.capacitySource, 'observed-floor');
    assert.equal(metrics.context.pressure, 'healthy');
    assert.ok(metrics.steps[0].estimatedCostUsd > 0);
    assert.ok(metrics.cache.lastCallAtMs > 0);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('static routes: /full and whitelisted modules are served; traversal and unknown modules are not', async () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-routes-'));
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'pd') };
  const started = await startServer({ env, port: 0 });
  const base = `http://127.0.0.1:${started.port}`;
  const auth = { headers: { 'X-Sidecar-Token': started.token } };
  try {
    const paths = listPagePaths();
    assert.ok(paths.includes('/full'));
    assert.ok(paths.includes('/js/i18n.js'));
    for (const p of paths) {
      const res = await fetch(base + p, auth);
      assert.equal(res.status, 200, p);
    }
    const full = await fetch(`${base}/full`);
    assert.match(full.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    const html = await full.text();
    assert.equal(html.includes('<script src="/app.js"></script>'), true);
    assert.equal(html.includes('type="module"'), false, 'sidecar iframe must use classic script, not CORS module');
    assert.equal(await (await fetch(`${base}/app.js`, auth)).text(), buildBundle(), 'app.js bundle must be up to date');
    for (const p of ['/js/../main.mjs', '/js/%2e%2e%2fmain.mjs', '/js/missing.js', '/js/I18N.js', '/lib/models.mjs']) {
      const res = await fetch(base + p, auth);
      assert.notEqual(res.status, 200, p);
    }
    assert.equal((await fetch(`${base}/api/history?range=7`, auth)).status, 200);
    assert.equal((await fetch(`${base}/api/history?range=8`, auth)).status, 400);
    assert.equal((await fetch(`${base}/api/history?range=7`)).status, 401);
  } finally {
    await new Promise((r) => started.server.close(r));
    rmSync(appData, { recursive: true, force: true });
  }
});

test('host conversation titles follow ConversationService annotations.title, renames, and respect privacy toggle', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1:5387'), true);
  assert.equal(isLoopbackAddress('localhost:63795'), true);
  assert.equal(isLoopbackAddress('[::1]:8080'), true);
  assert.equal(isLoopbackAddress('attacker.invalid:443'), false);
  assert.equal(isLoopbackAddress('127.0.0.1:99999'), false);
  // Refuses to send CSRF token to non-loopback address.
  assert.equal((await fetchHostConversationTitles({ ANTIGRAVITY_LS_ADDRESS: '192.0.2.1:80', ANTIGRAVITY_CSRF_TOKEN: 'secret' })).size, 0);

  const appData = mkdtempSync(join(tmpdir(), 'agy-titles-'));
  const titledId = '11111111-2222-4333-8444-555555555555';
  const summaryOnlyId = '22222222-2222-4333-8444-555555555555';
  const offlineId = '33333333-2222-4333-8444-555555555555';
  const childId = '44444444-2222-4333-8444-555555555555';
  const mkStep = (text) => [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(0), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(1), model: 'claude-opus-5-5-high', input_tokens: 500, cache_read_tokens: 1000, output_tokens: 100 },
  ];
  mkConversation(appData, titledId, mkStep('raw prompt for titled session'));
  mkConversation(appData, summaryOnlyId, mkStep('raw prompt for summary session'));
  mkConversation(appData, offlineId, mkStep('offline transcript fallback'));
  mkConversation(appData, childId, [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(2), content: `[Message] sender=${titledId} content=subtask` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(3), model: 'gemini-4-hydrogen-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 },
  ]);

  let currentTitle = 'Sidebar Auto Title';
  let lsCalls = 0;
  const mockLs = createServer((req, res) => {
    if (req.url === '/product.v1.ConversationService/ListConversations' && req.headers['x-antigravity-csrf-token'] === 'test-csrf') {
      lsCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [
          { id: titledId, annotations: { title: currentTitle }, state: { summary: 'ignored summary' } },
          { id: summaryOnlyId, annotations: { title: '' }, state: { summary: 'Host Summary Title' } },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsPort = mockLs.address().port;

  clearHostTitlesCache();
  clearTranscriptCaches();
  const pluginData = join(appData, 'pd');
  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
  };
  const started = await startServer({ env, port: 0 });
  const base = `http://127.0.0.1:${started.port}`;
  const auth = { headers: { 'X-Sidecar-Token': started.token } };
  try {
    // Default off: LS is not even called, and no titles are exposed.
    const offList = await (await fetch(`${base}/api/conversations`, auth)).json();
    assert.equal(lsCalls, 0);
    assert.equal(offList.conversations.every((c) => !c.title && !c.rootTitle), true);

    // Enable titles: host annotations.title > state.summary > transcript excerpt.
    await fetch(`${base}/api/preferences`, {
      method: 'POST',
      headers: { ...auth.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ showConversationTitles: true }),
    });
    const onList = await (await fetch(`${base}/api/conversations`, auth)).json();
    assert.equal(lsCalls, 1);
    const byId = Object.fromEntries(onList.conversations.map((c) => [c.conversationId, c]));
    assert.equal(byId[titledId].title, 'Sidebar Auto Title');
    assert.equal(byId[titledId].titleSource, 'host-title');
    assert.equal(byId[summaryOnlyId].title, 'Host Summary Title');
    assert.equal(byId[summaryOnlyId].titleSource, 'host-summary');
    assert.equal(byId[offlineId].title, 'offline transcript fallback');
    assert.equal(byId[offlineId].titleSource, 'transcript');
    assert.equal(byId[childId].rootTitle, 'Sidebar Auto Title');

    const metrics = await (await fetch(`${base}/api/metrics?conversationId=${titledId}`, auth)).json();
    assert.equal(metrics.title, 'Sidebar Auto Title');
    assert.equal(metrics.titleSource, 'host-title');

    // Rename in Antigravity + force refresh updates immediately.
    currentTitle = 'User Renamed Title';
    const refreshed = await (await fetch(`${base}/api/conversations?refresh=1`, auth)).json();
    assert.equal(refreshed.conversations.find((c) => c.conversationId === titledId).title, 'User Renamed Title');
    assert.equal(lsCalls, 2);

    // Titles are never persisted to usage-cache.json.
    const cacheText = readFileSync(join(pluginData, 'usage-cache.json'), 'utf8');
    assert.equal(cacheText.includes('Sidebar Auto Title'), false);
    assert.equal(cacheText.includes('User Renamed Title'), false);
  } finally {
    await new Promise((r) => started.server.close(r));
    await new Promise((r) => mockLs.close(r));
    rmSync(appData, { recursive: true, force: true });
  }
});
