import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDashboardService } from '../sidecars/dashboard/main.mjs';
import { readPreferences, sanitizePreferences, writePreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import { capacityDial, ring, sparkChart, strokeIcon } from '../sidecars/dashboard/public/js/charts.js';
import { setLocale, t } from '../sidecars/dashboard/public/js/i18n.js';
import { callFailures, capacityForecast, formatToolAction, renderOverview } from '../sidecars/dashboard/public/js/view-overview.js';
import { matchesSearch } from '../sidecars/dashboard/public/js/view-calls.js';

test('capacity dial fills at zero, partial usage and overflow without invalid SVG coordinates', () => {
  const previous = globalThis.document;
  globalThis.document = {
    createElementNS: (_, tag) => ({
      tag, attrs: {}, children: [],
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(node) { this.children.push(node); },
    }),
  };
  try {
    for (const [pct, on] of [[0, 0], [58.7, 36], [100, 61], [121, 61]]) {
      const svg = capacityDial(pct);
      const ticks = svg.children[0].children;
      assert.equal(ticks.length, 61);
      assert.equal(ticks.filter((tick) => tick.attrs.stroke === 'var(--dial-ink)').length, on);
      assert.doesNotMatch(JSON.stringify(svg), /NaN|Infinity/);
    }
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('capacity forecast prefers turns, handles zero, and suppresses stale estimates', () => {
  setLocale('zh-CN');
  assert.equal(t('capacityLabel'), '上下文容量');
  const forecast = { turnsRemaining: 10, stepsRemaining: 23 };
  assert.deepEqual(capacityForecast({ forecast }), { text: '10', unit: '轮对话' });
  assert.deepEqual(capacityForecast({ forecast: { stepsRemaining: 23 } }), { text: '23', unit: '次调用' });
  assert.equal(capacityForecast({ forecast: { turnsRemaining: 0, stepsRemaining: 8 } }).text, '下一轮');
  assert.equal(capacityForecast({ forecast: { turnsRemaining: null, stepsRemaining: null } }), null);
  assert.equal(capacityForecast({}), null);
  assert.equal(capacityForecast({ forecast, conversationKind: 'agent' }), null);
  assert.equal(capacityForecast({ forecast, context: { switchPending: true } }), null);
  assert.equal(capacityForecast({ forecast, context: { justCompacted: true } }), null);
  setLocale('en');
  assert.deepEqual(capacityForecast({ forecast: { stepsRemaining: 110 } }), { text: '99+', unit: 'calls' });
  setLocale('zh-CN');
});

test('failure shortcut handles older dashboards and counts results across turns, not just rows', () => {
  assert.deepEqual(callFailures(), { total: 0, current: 0, tools: 0 });
  assert.deepEqual(callFailures([{ turnIndex: 1, toolErrors: 0 }]), { total: 0, current: 0, tools: 0 });
  const steps = [
    { turnIndex: 1, toolCount: 4, toolErrors: 2 },
    { turnIndex: 2, tools: ['test'], toolErrors: 1 },
    { turnIndex: 2, toolCount: 0, toolErrors: 1 },
  ];
  assert.deepEqual(callFailures(steps), { total: 4, current: 2, tools: 3 });
  assert.deepEqual(callFailures([...steps, { turnIndex: 3 }]), { total: 4, current: 0, tools: 3 });
  assert.ok(matchesSearch({ failedTools: ['run_test'] }, 'RUN_test'));
});

test('parallel tool errors follow result IDs, stay separate from system errors, and never expose raw text', (ctx) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-v18-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, ANTIGRAVITY_APP_DATA_DIR: root, PLUGIN_DATA: join(root, 'plugin_data', 'agy-context-monitor') };
  writePreferences({ privacyMode: true }, env);
  const conversationId = 'cccccccc-0000-4000-8000-000000000018';
  const logs = join(root, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const planner = { type: 'PLANNER_RESPONSE', input_tokens: 8000, output_tokens: 500 };
  const rows = [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'SECRET_REQUEST' },
    { ...planner, tool_calls: [{ id: 'a', name: 'read_file' }, { id: 'b', name: 'run_test', args: { cmd: 'SECRET_ARGS' } }] },
    { type: 'GENERIC', tool_call_id: 'b', content: 'Command exited with code 1. SECRET_OUTPUT' },
    { type: 'GENERIC', tool_call_id: 'a', content: 'Command exited with code 0.' },
    { type: 'ERROR_MESSAGE', content: 'SECRET_MESSAGE' },
    { ...planner, tool_calls: [{ name: '/private/SECRET_PATH' }, { name: 'list_dir' }] },
    { type: 'GENERIC', status: 'FAILED' },
    { type: 'GENERIC', content: 'Tool call failed: SECRET_OUTPUT' },
  ];
  writeFileSync(join(logs, 'transcript.jsonl'), rows.map((r, step_index) => JSON.stringify({
    source: 'MODEL', status: 'DONE', step_index, created_at: new Date(1_760_000_000_000 + step_index * 1000).toISOString(), ...r,
  })).join('\n') + '\n');
  const service = createDashboardService({ env });
  const response = service.getMetrics({ conversationId });
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.body, /SECRET_/);
  const { steps, insights } = JSON.parse(response.body);
  assert.deepEqual(steps[0].failedTools, ['run_test']);
  assert.equal(steps[0].toolFailureCount, 1);
  assert.equal(steps[0].toolErrors, 2);
  assert.deepEqual(steps[1].failedTools, ['unknown', 'list_dir']);
  assert.equal(insights.tools.find((x) => x.name === 'read_file').errors, 0);
  assert.deepEqual(callFailures(steps), { total: 4, current: 4, tools: 3 });
  assert.equal(steps[0].toolLabel, undefined);
});

test('tool action labels translate cleanly in zh-CN and en, and labels omit classic version suffix', () => {
  setLocale('zh-CN');
  assert.equal(t('uiStyles').classic, '经典');
  assert.equal(formatToolAction('edit_file'), '编辑文件');
  assert.equal(formatToolAction('read_file'), '读取文件');
  assert.equal(formatToolAction('run_command'), '运行命令');
  assert.equal(formatToolAction('grep_search'), '搜索代码');
  assert.equal(formatToolAction('invoke_subagent'), '调用子代理');
  assert.equal(formatToolAction(null), '模型回复');
  setLocale('en');
  assert.equal(t('uiStyles').classic, 'Classic');
  assert.equal(formatToolAction('edit_file'), 'Edit file');
  assert.equal(formatToolAction('run_command'), 'Run command');
  assert.equal(formatToolAction(null), 'Model reply');
  setLocale('zh-CN');
});

test('uiStyle preference defaults to paper, accepts classic, persists cleanly, and rejects invalid values', (ctx) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-uistyle-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, ANTIGRAVITY_APP_DATA_DIR: root, PLUGIN_DATA: join(root, 'plugin_data', 'agy-context-monitor') };

  assert.equal(sanitizePreferences({}).uiStyle, 'paper');
  assert.equal(sanitizePreferences({ uiStyle: 'classic' }).uiStyle, 'classic');
  assert.equal(sanitizePreferences({ uiStyle: 'paper' }).uiStyle, 'paper');
  assert.equal(sanitizePreferences({ uiStyle: 'legacy-180' }).uiStyle, 'paper');

  writePreferences({ uiStyle: 'classic' }, env);
  assert.equal(readPreferences(env).uiStyle, 'classic');
  writePreferences({ uiStyle: 'invalid' }, env);
  assert.equal(readPreferences(env).uiStyle, 'classic');
  writePreferences({ uiStyle: 'paper' }, env);
  assert.equal(readPreferences(env).uiStyle, 'paper');
});

test('classic ring, sparkChart, and strokeIcon render valid SVG/DOM nodes across edge cases', () => {
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  class FakeNode {
    constructor(tag) {
      this.tag = tag;
      this.attrs = {};
      this.style = {};
      this.children = [];
      this.textContent = '';
      this.listeners = [];
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(node) { this.children.push(node); return node; }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener(ev, fn) { this.listeners.push([ev, fn]); }
  }
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
    createTextNode: (text) => { const n = new FakeNode('#text'); n.textContent = text; return n; },
    createDocumentFragment: () => new FakeNode('#fragment'),
  };
  try {
    for (const pct of [0, 58.7, 100, 130]) {
      const r = ring({ percent: pct, pressure: pct > 80 ? 'high' : 'healthy', center: `${pct}%`, sub: 'OK' });
      assert.equal(r.tag, 'svg');
      assert.doesNotMatch(JSON.stringify(r), /NaN|Infinity/);
    }
    for (const pts of [
      [{ value: 100, label: '#1', tip: 'one' }],
      [50, 62, 58, 74, 88, 95, 110].map((v, i) => ({ value: v, label: `#${i + 1}`, tip: `${v}` })),
    ]) {
      const chart = sparkChart(pts, { color: 'var(--dial)', endLabel: 'Now' });
      assert.equal(chart.tag, 'div');
      assert.doesNotMatch(JSON.stringify(chart), /NaN|Infinity/);
    }
    const ic = strokeIcon('terminal', 15);
    assert.equal(ic.tag, 'svg');
    assert.equal(ic.attrs.fill, 'none');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevNode === undefined) delete globalThis.Node;
    else globalThis.Node = prevNode;
  }
});

test('gauge overview omits compacted banner and places failure pill beside recent calls', () => {
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  class FakeNode {
    constructor(tag) {
      this.tag = tag;
      this.className = '';
      this.attrs = {};
      this.style = {};
      this.children = [];
      this.textContent = '';
      this.listeners = [];
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(node) { this.children.push(node); return node; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    addEventListener(ev, fn) { this.listeners.push([ev, fn]); }
  }
  const findAll = (root, pred, out = []) => {
    if (!root || typeof root !== 'object') return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) findAll(c, pred, out);
    return out;
  };
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
    createTextNode: (text) => { const n = new FakeNode('#text'); n.textContent = text; return n; },
    createDocumentFragment: () => new FakeNode('#fragment'),
  };
  try {
    setLocale('zh-CN');
    const clicks = [];
    const data = {
      exists: true,
      conversationId: 'conv-1',
      model: { name: 'Gemini 4 Neon', capacitySource: 'effective-model' },
      context: { usedTokens: 3810, totalTokens: 524000, remainingTokens: 520190, pressure: 'healthy', justCompacted: true, cacheHitRate: 0 },
      tps: { recentTps: 71, sessionTps: 124.4, series: [{ stepIndex: 1, tps: 71, outputTokens: 200, elapsedSec: 2.8, timingSource: 'hook' }] },
      sessionTotals: { uncachedInputTokens: 1000, outputTokens: 500, plannerSteps: 2, cost: { estimatedCostUsd: 0.12 } },
      steps: [
        { stepIndex: 1, turnIndex: 1, contextTokens: 1000, outputTokens: 200, elapsedSec: 2.8, tools: ['read_file'], toolCount: 1, toolErrors: 0 },
        { stepIndex: 2, turnIndex: 1, contextTokens: 2000, outputTokens: 300, elapsedSec: 3.1, tools: ['run_command'], toolCount: 1, toolErrors: 3, failedTools: ['run_command'] },
      ],
    };
    const makeCtx = (uiStyle) => ({
      width: 390,
      state: { prefs: { uiStyle, privacyMode: false }, view: { overview: { trend: 'speed', compView: 'bar', expandedStep: null, showDetails: false } } },
      actions: { showCalls: (filter) => clicks.push(filter), setView: () => {}, goToStep: () => {}, openHandoff: () => {}, canOpenConversation: () => false },
    });

    const paperRoot = new FakeNode('section');
    renderOverview(paperRoot, data, makeCtx('paper'));
    assert.equal(findAll(paperRoot, (n) => /\bbanner\b/.test(n.className)).length, 0);
    assert.equal(findAll(paperRoot, (n) => /\bfailure-link\b/.test(n.className)).length, 0);
    const recentHead = findAll(paperRoot, (n) => /\brecent-head\b/.test(n.className))[0];
    assert.ok(recentHead);
    const pills = findAll(recentHead, (n) => /\bfailure-pill\b/.test(n.className));
    assert.equal(pills.length, 1);
    const clickHandler = pills[0].listeners.find(([ev]) => ev === 'click')?.[1];
    assert.equal(typeof clickHandler, 'function');
    clickHandler();
    assert.deepEqual(clicks, ['errors']);

    const classicRoot = new FakeNode('section');
    renderOverview(classicRoot, data, makeCtx('classic'));
    assert.equal(findAll(classicRoot, (n) => /\bbanner\b/.test(n.className)).length, 1);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevNode === undefined) delete globalThis.Node;
    else globalThis.Node = prevNode;
  }
});
