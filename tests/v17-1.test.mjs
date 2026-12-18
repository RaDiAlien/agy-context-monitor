import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { writePreferences } from '../sidecars/dashboard/lib/preferences.mjs';
import { redactHandoffText } from '../sidecars/dashboard/lib/redaction.mjs';
import { clearTranscriptCaches } from '../sidecars/dashboard/lib/transcript.mjs';
import { clearRollupCache, computeUsageRollup } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { createDashboardService } from '../sidecars/dashboard/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function makeFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-v171-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const app = join(tmp, 'antigravity');
  const conversationId = randomUUID();
  const env = {
    HOME: tmp,
    PATH: process.env.PATH,
    ANTIGRAVITY_APP_DATA_DIR: app,
    PLUGIN_DATA: join(app, 'plugin_data', 'agy-context-monitor'),
  };
  const logs = join(app, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript.jsonl');
  const svc = createDashboardService({ env });
  const baseTime = Date.now();
  const encode = (rows, offset = 0) => rows
    .map((r, i) => JSON.stringify({ status: 'DONE', step_index: offset + i, created_at: new Date(baseTime).toISOString(), ...r }))
    .join('\n') + '\n';
  return {
    svc,
    conversationId,
    env,
    file,
    prefs: (patch) => writePreferences(patch, env),
    save: (rows) => {
      writeFileSync(file, encode(rows), 'utf8');
      clearTranscriptCaches();
      clearRollupCache();
    },
    append: (rows, offset) => {
      appendFileSync(file, encode(rows, offset), 'utf8');
      clearTranscriptCaches();
      clearRollupCache();
    },
    handoff: () => JSON.parse(svc.getHandoff({ conversationId }).body),
    history: () => JSON.parse(svc.getHistory({ range: '1' }).body),
    runBudgetHook: () => {
      const proc = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'hooks/record-timing.mjs'), 'post'], {
        env,
        cwd: tmp,
        encoding: 'utf8',
        timeout: 8000,
        input: JSON.stringify({ conversationId, hookEventName: 'PostInvocation', transcriptPath: file }),
      });
      assert.equal(proc.status, 0, proc.stderr);
      const steps = JSON.parse(proc.stdout).injectSteps || [];
      return steps.filter((s) => /daily budget|每日预算/i.test(s.systemMessage.metadata.user_markdown)).length;
    },
  };
}

const req = (msg) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${msg}\n</USER_REQUEST>` });
const answer = (input) => ({
  type: 'PLANNER_RESPONSE',
  source: 'MODEL',
  model: 'gemini-4-hydrogen-high',
  input_tokens: input,
  cache_read_tokens: 0,
  output_tokens: 10,
});

test('v1.7.1 P0: content-addressed redaction IDs and brief revision prevent wrong-item restoration after sliding window', (t) => {
  const f = makeFixture(t);
  f.prefs({ privacyMode: false, showConversationTitles: false });
  const rows = [req('Read /Users/Example/Project/public.txt'), req('password=UnselectedSecret0123')];
  while (rows.length < 12) rows.push(req(`Task ${rows.length}`));
  f.save(rows);

  const brief = f.handoff();
  assert.match(brief.revision, /^[a-f0-9]{16}$/);
  const pathItem = brief.redaction.items.find((i) => i.category === 'path');
  assert.ok(pathItem);
  assert.match(pathItem.id, /^p_[a-f0-9]{16}$/);

  // Shift window so path slides out of last-12 requests
  f.append([req('New task 12')], 12);

  // Without revision: content-addressed path ID matches nothing -> secret stays redacted!
  const noRev = f.svc.restoreHandoff({ conversationId: f.conversationId, restoreIds: [pathItem.id] });
  assert.equal(noRev.status, 200);
  assert.equal(noRev.body.includes('UnselectedSecret0123'), false);
  assert.deepEqual(JSON.parse(noRev.body).restoredIds, []);

  // With stale revision: returns 409 handoff_stale so UI refreshes cleanly!
  const staleRev = f.svc.restoreHandoff({
    conversationId: f.conversationId,
    revision: brief.revision,
    restoreIds: [pathItem.id],
  });
  assert.equal(staleRev.status, 409);
  assert.equal(JSON.parse(staleRev.body).error, 'handoff_stale');
});

test('v1.7.1 P0: export.js invalidates in-flight restore response when full redaction is re-enabled', async () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'sidecars/dashboard/public/js/export.js'), 'utf8');
  const seen = [];
  function el(tag, ...args) {
    const node = {
      tag,
      classList: { add() {} },
      replaceChildren() {},
      querySelector() { return null; },
      ...args.find((a) => a?.onclick),
    };
    seen.push(node);
    return node;
  }
  const ctx = {
    el,
    mdIcon() {},
    fmt() {},
    attachTip() {},
    t: (k) => (k === 'redactionCat' ? { path: 'Path' } : k),
    document: { querySelector() { return null; }, body: { appendChild() {} } },
  };
  runInNewContext(src.replace(/^import .*$/gm, '').replace(/^export /gm, ''), ctx, { timeout: 1500 });
  let resolveOld;
  await ctx.openHandoff({
    state: { metrics: { conversationId: randomUUID() } },
    getJson: async () => ({ revision: '0123456789abcdef', markdown: 'MASKED', redaction: { items: [{ category: 'path', id: 'p_0123456789abcdef', count: 1 }] } }),
    postJson: () => new Promise((res) => { resolveOld = res; }),
  });
  const chip = () => seen.findLast((n) => n.tag.startsWith('button.filter-chip'));
  const box = seen.find((n) => n.tag.startsWith('textarea'));
  chip().onclick(); // unredact -> fires postJson
  chip().onclick(); // re-redact immediately -> must bump requestSeq!
  assert.equal(box.value, 'MASKED');
  resolveOld({ markdown: 'UNMASKED_STALE_VALUE' });
  await new Promise((r) => setImmediate(r));
  assert.equal(box.value, 'MASKED');
});

test('v1.7.1 P1: redaction covers spaces in passwords/paths, numeric passwords, and Privacy Mode hides directory metadata', (t) => {
  const sample = [
    '{"password": "WordOne WordTwo"}',
    'cli --password "FlagOne FlagTwo" -u "admin:Pass With Space"',
    'password=956231',
    'tokens: 5000',
    'Open "/Users/alice/My Secret Project/notes file.md" and /Users/alice/My Secret Project/sub folder/app config.yaml today',
    'Win "C:\\Program Files\\Secret App\\creds.env" and C:\\Users\\alice\\My Docs\\secret file.txt ok',
    'URI file:///Users/alice/My Project/demo.txt done',
    'Compare /Users/alice/app.js and src/index.js',
  ].join('\n');
  const res = redactHandoffText(sample);
  for (const leak of [
    'WordOne', 'WordTwo', 'FlagOne', 'FlagTwo', 'Pass With Space',
    '956231', 'My Secret Project', 'sub folder', 'My Project', 'Secret App', 'My Docs',
  ]) {
    assert.equal(res.markdown.includes(leak), false, `must redact ${leak}`);
  }
  assert.match(res.markdown, /tokens: 5000/);
  assert.match(res.markdown, /today/);
  assert.match(res.markdown, /and src\/index\.js/);
  const privRes = redactHandoffText('C:\\Users\\alice\\My Docs\\secret file.txt ok', { privacyMode: true });
  assert.equal(privRes.markdown, '[PATH] ok');

  const f = makeFixture(t);
  f.prefs({ privacyMode: true });
  f.save([req('Read /Users/Example/DemoProjectOnly/readme.txt'), answer(100)]);
  const body = JSON.stringify(f.handoff());
  assert.equal(body.includes('DemoProjectOnly'), false, 'Privacy Mode metadata must not expose project directory');
  assert.equal(body.includes('readme.txt'), false, 'Privacy Mode metadata must not expose filename');
});

test('v1.7.1 P1: daily budget alerts work independently of inlineContextAlert, without dashboard refresh, and with archived ledger', (t) => {
  // 1. Independent of inlineContextAlert
  const f1 = makeFixture(t);
  f1.prefs({ locale: 'en', inlineContextAlert: false, keepLedger: true, dailyBudget: { enabled: true, metric: 'freshTokens', limit: 1000, warnPercent: 80 } });
  f1.save([req('first'), answer(840)]);
  assert.equal(f1.history().dailyBudget.status, 'warning');
  assert.equal(f1.runBudgetHook(), 1);
  assert.equal(f1.runBudgetHook(), 0);

  // 2. Detects crossing threshold in hook even when dashboard did not refresh
  const f2 = makeFixture(t);
  f2.prefs({ locale: 'en', inlineContextAlert: true, keepLedger: true, dailyBudget: { enabled: true, metric: 'freshTokens', limit: 1000, warnPercent: 80 } });
  f2.save([req('first'), answer(480)]);
  assert.equal(f2.history().dailyBudget.used, 490);
  assert.equal(f2.runBudgetHook(), 0);
  f2.append([req('second'), answer(350)], 2);
  assert.equal(f2.runBudgetHook(), 1);

  // 3. Keeps archived ledger totals in dailyBudget when keepLedger is true
  const f3 = makeFixture(t);
  f3.prefs({ locale: 'en', inlineContextAlert: true, keepLedger: true, dailyBudget: { enabled: true, metric: 'freshTokens', limit: 1000, warnPercent: 80 } });
  f3.save([req('initial'), answer(1150)]);
  assert.equal(f3.history().dailyBudget.used, 1160);
  rmSync(f3.file);
  clearTranscriptCaches();
  clearRollupCache();
  const afterDel = f3.history();
  assert.equal(afterDel.range.ledgerConversations, 1);
  assert.equal(afterDel.range.totals.freshTokens, 1160);
  assert.equal(afterDel.dailyBudget.used, 1160);
});

test('v1.7.1 P2: unbiased P50/P95 histogram beyond 120 samples and zero-byte transcript snapshot protection', (t) => {
  // 1. Zero-byte truncation preserves prior valid usage snapshot without archiving
  const f1 = makeFixture(t);
  f1.save([req('initial'), answer(490)]);
  assert.equal(f1.history().range.totals.freshTokens, 500);
  writeFileSync(f1.file, '', 'utf8');
  clearTranscriptCaches();
  clearRollupCache();
  const afterTrunc = f1.history();
  assert.equal(afterTrunc.range.totals.freshTokens, 500);
  assert.equal(afterTrunc.range.ledgerConversations, 0);

  // 2. Unbiased P50 & P95 across 140 calls (120 at 4s + 20 at 15s -> P50 = 4s, P95 = 15s)
  const f2 = makeFixture(t);
  const start = Date.parse('2026-11-30T01:00:00Z');
  const iso = (sec) => new Date(start + sec * 1000).toISOString();
  const rows = [];
  for (let i = 0; i < 140; i++) {
    const s = i * 30;
    const latency = i < 120 ? 4 : 15;
    rows.push({ ...req(`Measure ${i}`), created_at: iso(s) });
    rows.push({
      ...answer(1000),
      output_tokens: 400,
      created_at: iso(s + 1),
      tool_calls: [{ name: 'read_file', args: { Path: '/repo/sample.txt' } }],
    });
    rows.push({
      type: 'GENERIC',
      source: 'MODEL',
      created_at: iso(s + 1 + latency),
      content: `Created At: ${iso(s + 1)}\nCompleted At: ${iso(s + 1 + latency)}\nSynthetic result`,
    });
  }
  f2.save(rows);
  const perf = computeUsageRollup({ env: f2.env, nowMs: start + 7_200_000, rangeDays: 1 }).range.modelPerf[0];
  assert.equal(perf.measuredSteps, 140);
  assert.equal(perf.medianLatencySec, 4);
  assert.equal(perf.p95LatencySec, 15);
});
