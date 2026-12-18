import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildHandoffMarkdown,
  clearInsightsCache,
  readConversationHandoff,
  readConversationInsights,
  summarizeInsightsForMetrics,
} from '../sidecars/dashboard/lib/insights.mjs';
import {
  clearContextSourcesCache, normalizeWorkspacePaths, parseFrontMatter, scanContextSources, splitResidual,
} from '../sidecars/dashboard/lib/context-sources.mjs';
import { clearTranscriptCaches } from '../sidecars/dashboard/lib/transcript.mjs';
import { computeUsageRollup } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { sanitizePreferences, writePreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import { createDashboardService } from '../sidecars/dashboard/main.mjs';

const iso = (sec) => new Date(Date.parse('2026-11-15T10:00:00Z') + sec * 1000).toISOString();
const writeJsonl = (file, rows) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const header = (start, end) => `Created At: ${start}\nCompleted At: ${end}\n`;

function mkConversation(appData, id, rows, { full = null } = {}) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeJsonl(join(logs, 'transcript.jsonl'), rows);
  if (full) writeJsonl(join(logs, 'transcript_full.jsonl'), full);
  return join(logs, 'transcript.jsonl');
}

const CONV = 'cccccccc-0000-4000-8000-000000000001';

function sampleRows() {
  return [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: iso(0), content: '<USER_REQUEST>\nRefactor the parser.\n不要修改公共 API。\n</USER_REQUEST>' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: iso(1), input_tokens: 1000, cache_read_tokens: 0, output_tokens: 400,
      thinking: 't'.repeat(780),
      tool_calls: [
        { name: 'read_file', args: { Path: '/repo/src/parser.mjs' } },
        { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Unit tests' } },
      ],
    },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: iso(2), content: `${header(iso(1), iso(3))}${'x'.repeat(3900)}` },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: iso(2), content: `${header(iso(1), iso(9))}Command exited with code 1.\nFAIL` },
    {
      step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: iso(10), input_tokens: 2000, cache_read_tokens: 1000, output_tokens: 300,
      tool_calls: [{ name: 'edit_file', args: { Path: '/repo/src/parser.mjs' } }],
    },
    { step_index: 5, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: iso(11), content: `${header(iso(10), iso(12))}Made 1 replacement` },
    { step_index: 6, type: 'CHECKPOINT', source: 'SYSTEM', created_at: iso(20), content: 'SUMMARY OF EARLIER WORK', output_tokens: 800 },
    { step_index: 7, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: iso(30), content: '<USER_REQUEST>\nNow add tests, keep it zero-dependency.\n</USER_REQUEST>' },
    {
      step_index: 8, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: iso(31), input_tokens: 500, cache_read_tokens: 2000, output_tokens: 200,
      content: 'Working on tests.', tool_calls: [{ name: 'read_file', args: { Path: '/repo/test/a.test.mjs' } }],
    },
    { step_index: 9, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: iso(32), content: `${header(iso(31), iso(33))}${'y'.repeat(1950)}` },
  ];
}

test('insights: tool ranking, errors, wall time, hogs since checkpoint, thinking and handoff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ins-'));
  try {
    const rows = sampleRows();
    const file = mkConversation(dir, CONV, rows.map((r) => ({ ...r, content: r.type === 'GENERIC' ? 'short' : r.content })), { full: rows });
    clearInsightsCache();
    const ins = readConversationInsights(file);
    assert.equal(ins.source, 'full');
    const read = ins.tools.find((x) => x.name === 'read_file');
    assert.equal(read.calls, 2);
    assert.equal(read.avgMs, 2000);
    const cmd = ins.tools.find((x) => x.name === 'run_command');
    assert.equal(cmd.errors, 1, 'non-zero exit code counts as a failure');
    assert.equal(cmd.maxMs, 8000);
    assert.equal(ins.errorCount, 1);

    const step1 = ins.stepInfo.get(1);
    assert.deepEqual(step1.tools, ['read_file', 'run_command']);
    assert.equal(step1.errors, 1);
    assert.ok(step1.thinkingTokens >= 190 && step1.thinkingTokens <= 210);
    assert.ok(step1.resultTokens >= 1000);

    // Hogs only cover the context after the latest checkpoint.
    assert.ok(ins.hogs.every((h) => h.stepIndex >= 7));
    assert.equal(ins.hogs[0].tool, 'read_file');
    assert.equal(ins.hogs[0].label, 'a.test.mjs');
    assert.equal(ins.hogs[0].stepIndex, 9);
    assert.equal(ins.hogs[0].callStepIndex, 8, 'tool results point at the model call that requested them');
    assert.equal(ins.hogs.find((h) => h.kind === 'user').callStepIndex, 8);

    const summary = summarizeInsightsForMetrics(ins, { usedTokens: 300, outputTokens: 900 });
    assert.ok(summary.hogs.reduce((a, h) => a + h.tokens, 0) <= 300, 'hogs are scaled to the measured context');
    assert.equal(summary.thinking.totalTokens, ins.thinking.totalTokens);
    assert.equal(JSON.stringify(summary).includes('Refactor the parser'), false, 'metrics summary carries no request text');
    assert.deepEqual(summarizeInsightsForMetrics(ins, { usedTokens: 300, justCompacted: true }).hogs, []);

    assert.equal(ins.handoff, undefined, 'cached insights retain no verbatim handoff text');
    assert.equal(JSON.stringify(ins).includes('Refactor the parser'), false, 'cached insights carry no user text');

    const handoff = readConversationHandoff(file);
    const fakeMetrics = { conversationId: CONV, model: { name: 'M' }, context: { usedTokens: 10, totalTokens: 100, usedPercent: 10 }, sessionTotals: { plannerSteps: 3 }, compaction: { count: 1 } };
    const mdRedacted = buildHandoffMarkdown(handoff, fakeMetrics, { zh: false, title: 'T' });
    assert.match(mdRedacted, /^# Handoff brief · T/);
    assert.match(mdRedacted, /Refactor the parser\./);
    assert.match(mdRedacted, /不要修改公共 API。/, 'constraints are kept verbatim');
    assert.match(mdRedacted, /## User constraints/);
    assert.match(mdRedacted, /`\[PATH\]\/parser\.mjs`/, 'absolute paths are auto-redacted by default');
    assert.match(mdRedacted, /Unit tests: `npm test`/);
    assert.match(mdRedacted, /SUMMARY OF EARLIER WORK/);

    const mdRaw = buildHandoffMarkdown(handoff, fakeMetrics, { zh: false, title: 'T', redact: false });
    assert.match(mdRaw, /`\/repo\/src\/parser\.mjs`/, 'redact: false preserves original paths');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('context sources: always-on rules, model_decision descriptions, skill index and lazy MCP names', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-src-'));
  try {
    const appData = join(root, '.gemini', 'antigravity');
    const config = join(root, '.gemini', 'config');
    mkdirSync(join(config, 'rules'), { recursive: true });
    writeFileSync(join(config, 'GEMINI.md'), 'r'.repeat(3900));
    writeFileSync(join(config, 'rules', 'style.md'), `---\ntrigger: model_decision\ndescription: Use for CSS work\n---\n${'b'.repeat(39000)}`);
    writeFileSync(join(config, 'rules', 'manual.md'), `---\ntrigger: manual\n---\n${'m'.repeat(3900)}`);
    mkdirSync(join(appData, 'builtin', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(appData, 'builtin', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Does alpha things\n---\nbody');
    mkdirSync(join(appData, 'mcp', 'srv'), { recursive: true });
    writeFileSync(join(appData, 'mcp', 'srv', 'tool_a.json'), JSON.stringify({ name: 'a', schema: { x: 'y'.repeat(800) } }));
    const ws = join(root, 'proj');
    mkdirSync(join(ws, '.git'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'rules'), { recursive: true });
    writeFileSync(join(ws, '.agents', 'rules', 'team.md'), 'w'.repeat(390));

    clearContextSourcesCache();
    const env = { ANTIGRAVITY_APP_DATA_DIR: appData };
    const src = scanContextSources({ env, workspacePaths: [`file://${ws}`] });
    const byName = Object.fromEntries(src.rules.map((r) => [r.name, r]));
    assert.ok(Math.abs(byName['GEMINI.md'].tokens - 1000) <= 2);
    assert.ok(byName['style.md'].tokens < 60, 'model_decision rules only cost their description');
    assert.equal(byName['manual.md'].tokens, 0);
    assert.equal(byName['team.md'].scope, 'workspace');
    assert.equal(src.skills.count, 1);
    assert.equal(src.mcp.tools, 1);
    assert.ok(src.mcp.schemaTokens > src.mcp.tokens, 'lazy MCP tools only cost their name');
    assert.equal(JSON.stringify(src).includes('rrrr'), false, 'no file content leaves the scanner');

    const split = splitResidual(50_000, src);
    assert.equal(split.parts.reduce((a, p) => a + p.tokens, 0), 50_000);
    assert.equal(split.parts.at(-1).key, 'systemPrompt');
    const tight = splitResidual(100, src);
    assert.equal(tight.scaled, true);
    assert.equal(tight.parts.reduce((a, p) => a + p.tokens, 0), 100);
    assert.equal(splitResidual(0, src), null);

    assert.deepEqual(normalizeWorkspacePaths(['relative/dir', '/definitely/not/here', 'file:///%00bad']), []);
    assert.deepEqual(parseFrontMatter('---\nname: x\ndescription: a\n  b\n---\nbody').data, { name: 'x', description: 'a b' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('usage ledger keeps deleted conversations and period offset shifts the window', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-ledger-'));
  try {
    const keep = 'dddddddd-0000-4000-8000-000000000001';
    const gone = 'dddddddd-0000-4000-8000-000000000002';
    const rowsAt = (sec, tokens) => [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(sec), content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(sec + 1), model: 'claude-opus-5-5-high', input_tokens: tokens, cache_read_tokens: 0, output_tokens: 100 },
    ];
    mkConversation(appData, keep, rowsAt(0, 1000));
    const goneFile = mkConversation(appData, gone, rowsAt(60, 5000));
    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'plugin_data', 'agy-context-monitor') };
    const nowMs = Date.parse(iso(3600));
    clearTranscriptCaches();
    const before = computeUsageRollup({ env, nowMs, rangeDays: 7 });
    assert.equal(before.range.totals.inputTokens, 6000);
    assert.equal(before.range.series.at(-1).models['Claude Opus 5.5 (High)'].input, 6000);

    rmSync(join(appData, 'brain', gone), { recursive: true, force: true });
    assert.ok(goneFile);
    const after = computeUsageRollup({ env, nowMs, rangeDays: 7 });
    assert.equal(after.conversations.length, 1);
    assert.equal(after.range.totals.inputTokens, 6000, 'deleted conversation still counted');
    assert.equal(after.range.ledgerConversations, 1);
    assert.ok(after.range.sessions.some((s) => s.archived && s.conversationId === `archived:${gone}`));

    const shifted = computeUsageRollup({ env, nowMs, rangeDays: 7, rangeOffset: 1 });
    assert.equal(shifted.range.offset, 1);
    assert.equal(shifted.range.totals.steps, 0);
    assert.equal(shifted.range.endKey < before.range.startKey, true);

    const cleared = computeUsageRollup({ env, nowMs, rangeDays: 7, keepLedger: false });
    assert.equal(cleared.range.totals.inputTokens, 1000, 'turning the ledger off drops archived totals');
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test('preferences v6 validate currency, rate, fontFamily and number style; service guards handoff and offset', () => {
  const p = sanitizePreferences({ currency: 'CNY', usdRate: 7.1, numberStyle: 'cjk', fontFamily: 'anthropic', keepLedger: false });
  assert.equal(p.currency, 'CNY');
  assert.equal(p.usdRate, 7.1);
  assert.equal(p.numberStyle, 'cjk');
  assert.equal(p.fontFamily, 'anthropic');
  assert.equal(p.keepLedger, false);
  const bad = sanitizePreferences({ currency: 'BTC', usdRate: -1, numberStyle: 'roman', fontFamily: 'comic-sans', keepLedger: 'yes' });
  assert.equal(bad.currency, 'USD');
  assert.equal(bad.usdRate, null);
  assert.equal(bad.numberStyle, 'auto');
  assert.equal(bad.fontFamily, 'auto');
  assert.equal(bad.keepLedger, true);

  const appData = mkdtempSync(join(tmpdir(), 'agy-v14svc-'));
  try {
    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'plugin_data', 'agy-context-monitor') };
    const saved = writePreferences({ currency: 'EUR', usdRate: 0.9 }, env);
    assert.equal(saved.currency, 'EUR');
    assert.equal(writePreferences({ usdRate: null }, env).usdRate, null);
    assert.equal(writePreferences({ locale: 'en' }, env).currency, 'EUR', 'unrelated patches keep the currency');

    const rows = sampleRows();
    mkConversation(appData, CONV, rows, { full: rows });
    clearTranscriptCaches();
    clearInsightsCache();
    const service = createDashboardService({ env });
    assert.equal(service.getHandoff({ conversationId: '../etc' }).status, 400);
    assert.equal(service.getHandoff({ conversationId: 'eeeeeeee-0000-4000-8000-000000000009' }).status, 404);
    const handoff = service.getHandoff({ conversationId: CONV });
    assert.equal(handoff.status, 200);
    assert.match(JSON.parse(handoff.body).markdown, /Now add tests, keep it zero-dependency\./);
    assert.equal(service.getHistory({ range: '7', offset: '-1' }).status, 400);
    assert.equal(service.getHistory({ range: '7', offset: '1.5' }).status, 400);
    assert.equal(JSON.parse(service.getHistory({ range: '7', offset: '2' }).body).range.offset, 2);

    const metrics = JSON.parse(service.getMetrics({ conversationId: CONV }).body);
    assert.ok(Array.isArray(metrics.insights.tools));
    assert.deepEqual(metrics.steps.find((s) => s.stepIndex === 1).tools, ['read_file', 'run_command']);
    assert.equal(metrics.steps.find((s) => s.stepIndex === 1).toolErrors, 1);
    assert.ok(metrics.contextSources && metrics.contextSources.totals);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});
