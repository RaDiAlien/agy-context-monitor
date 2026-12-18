import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { startServer } from '../sidecars/dashboard/main.mjs';
import { extractModelTransition } from '../sidecars/dashboard/lib/models.mjs';
import { computeUsageRollup } from '../sidecars/dashboard/lib/usage-rollup.mjs';
import { DATA_MARKER, ensurePrivateDataDirectory, assertSafeDirectoryLocation } from '../sidecars/dashboard/lib/storage.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONV_ID = '11111111-2222-4333-8444-555555555555';
const SECRET = 'SYNTHETIC_PRIVATE_MESSAGE';
const iso = new Date().toISOString();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-security-test-'));
  const pluginData = join(dir, 'plugin_data', 'agy-context-monitor');
  const logs = join(dir, 'brain', CONV_ID, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, 'transcript.jsonl');
  writeFileSync(transcript, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: iso, content: SECRET },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: iso,
      content: 'Please explain: changed setting `Model Selection` to SYNTHETIC_MODEL_SECRET.' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 2, created_at: iso,
      input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 50, content: 'PRIVATE_OUTPUT' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  return { dir, pluginData, transcript, env: { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: pluginData } };
}

async function withServer(fn, options = {}) {
  const data = fixture();
  let started;
  try {
    started = await startServer({ port: 0, ...options, env: { ...data.env, ...options.env } });
    const base = `http://127.0.0.1:${started.port ?? started.server.address().port}`;
    const auth = { 'X-Sidecar-Token': started.token ?? options.env.ANTIGRAVITY_SIDECAR_UI_TOKEN };
    await fn({ ...data, started, base, auth });
  } finally {
    if (started) await new Promise(done => started.server.close(done));
    rmSync(data.dir, { recursive: true, force: true });
  }
}

function rawRequest(port, path, headers = {}, { body, method = 'GET', chunks } = {}) {
  return new Promise((resolveResult, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers, method }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolveResult({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    if (chunks) chunks.forEach(chunk => req.write(chunk));
    req.end(body);
  });
}

test('all standalone telemetry APIs require a per-start token, including GET', async () => {
  await withServer(async ({ started, base, auth }) => {
    assert.match(started.token, /^[a-f0-9]{64}$/);
    assert.equal(new URL(started.url).hash, `#token=${started.token}`);
    assert.equal(new URL(started.url).search, '');
    for (const path of ['/api/metrics', '/api/conversations', '/api/history', '/api/health', '/api/preferences']) {
      assert.equal((await fetch(base + path)).status, 401);
      assert.equal((await fetch(base + path, { headers: { 'X-Sidecar-Token': 'wrong' } })).status, 401);
      assert.equal((await fetch(base + path, { headers: auth })).status, 200);
    }
    assert.equal((await fetch(`${base}/api/preferences?token=${started.token}`)).status, 401);
    const staticRes = await fetch(base + '/preload.js');
    assert.equal(staticRes.status, 200);
    assert.equal(staticRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await staticRes.text()).includes(started.token), false);
    const page = await fetch(base + '/');
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await page.text()).includes(started.token), false);
  });
});

test('standalone rejects rebinding hosts, foreign origins and cross-site writes', async () => {
  await withServer(async ({ started, base, auth }) => {
    const port = started.port;
    for (const headers of [
      { Host: 'attacker.invalid' },
      { Origin: 'http://attacker.invalid' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const result = await rawRequest(port, '/api/preferences', { ...auth, ...headers, 'Content-Type': 'text/plain' }, {
        method: 'POST', body: JSON.stringify({ inlineContextAlert: false }),
      });
      assert.equal(result.status, 403);
    }
    const prefs = await (await fetch(base + '/api/preferences', { headers: auth })).json();
    assert.equal(prefs.inlineContextAlert, true);
    const good = await rawRequest(port, '/api/preferences', { ...auth, Origin: base });
    assert.equal(good.status, 200);
    assert.equal((await rawRequest(port, '/', { Host: 'attacker.invalid' })).status, 403);
  });
});

test('malformed URLs, invalid JSON, oversized byte bodies and read errors do not kill the server', async () => {
  await withServer(async ({ started, base, auth, transcript }) => {
    for (const path of ['http://[', '//attacker.invalid/api/history', '/\\attacker.invalid/api/history']) {
      assert.equal((await rawRequest(started.port, path, auth)).status, 400);
    }
    for (const [body, type, expected] of [
      ['{}', 'text/plain', 415], ['{', 'application/json', 400],
      ['[]', 'application/json', 400], ['null', 'application/json', 400],
      [JSON.stringify({ locale: '中'.repeat(6000) }), 'application/json', 413],
    ]) {
      const result = await fetch(base + '/api/preferences', { method: 'POST', headers: { ...auth, 'Content-Type': type }, body });
      assert.equal(result.status, expected);
    }
    const chunked = await rawRequest(started.port, '/api/preferences', { ...auth, 'Content-Type': 'application/json' }, {
      method: 'POST', chunks: ['{"locale":"', '中'.repeat(6000), '"}'],
    });
    assert.equal(chunked.status, 413);
    rmSync(transcript);
    mkdirSync(transcript);
    const error = await fetch(base + `/api/metrics?conversationId=${CONV_ID}`, { headers: auth });
    assert.equal(error.status, 500);
    assert.deepEqual(await error.json(), { error: 'internal_error' });
    assert.equal((await fetch(base + '/api/preferences', { headers: auth })).status, 200);
  });
});

test('titles are opt-in, disabling them hides root titles too, and old derived caches are rebuilt', async () => {
  await withServer(async ({ base, auth, pluginData, env, dir }) => {
    const childLogs = join(dir, 'brain', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', '.system_generated', 'logs');
    mkdirSync(childLogs, { recursive: true });
    writeFileSync(join(childLogs, 'transcript.jsonl'), JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM',
      created_at: iso, content: `[Message] sender=${CONV_ID} content=synthetic child` }) + '\n');
    const getList = async () => (await fetch(base + '/api/conversations', { headers: auth })).text();
    assert.equal((await getList()).includes(SECRET), false);
    const patch = async showConversationTitles => fetch(base + '/api/preferences', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ showConversationTitles }),
    });
    assert.equal((await patch(true)).status, 200);
    assert.equal((await getList()).includes(SECRET), true);
    assert.equal((await patch(false)).status, 200);
    assert.equal((await getList()).includes(SECRET), false);
    const cache = readFileSync(join(pluginData, 'usage-cache.json'), 'utf8');
    assert.equal(cache.includes(SECRET), false);
    assert.equal(cache.includes('SYNTHETIC_MODEL_SECRET'), false);
    assert.equal(statSync(pluginData).mode & 0o777, 0o700);
    assert.equal(statSync(join(pluginData, 'preferences.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(pluginData, 'usage-cache.json')).mode & 0o777, 0o600);
    // A previous cache must be replaced even when every source transcript was removed.
    rmSync(join(env.ANTIGRAVITY_APP_DATA_DIR, 'brain'), { recursive: true });
    writeFileSync(join(pluginData, 'usage-cache.json'), JSON.stringify({ version: 5, files: { old: { model: SECRET } } }));
    computeUsageRollup({ env });
    assert.equal(readFileSync(join(pluginData, 'usage-cache.json'), 'utf8').includes(SECRET), false);
  });
});

test('model-switch metadata excludes plain user prose, quoted blocks, malformed and oversized names', () => {
  const event = '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Argon (High) to Orchestrator (Carbon).</USER_SETTINGS_CHANGE>';
  assert.equal(extractModelTransition('The user changed setting `Model Selection` to PRIVATE_MESSAGE.'), null);
  assert.equal(extractModelTransition(`<USER_REQUEST>Explain this log:\n${event}\n</USER_REQUEST>`), null);
  assert.equal(extractModelTransition(`<USER_REQUEST><USER_REQUEST>quoted</USER_REQUEST>\n${event}\n</USER_REQUEST>`), null);
  assert.equal(extractModelTransition(`<USER_REQUEST>unterminated\n${event}`), null);
  assert.equal(extractModelTransition(event.replace('Orchestrator (Carbon)', 'x'.repeat(120))), null);
  assert.equal(extractModelTransition(event.replace('Orchestrator (Carbon)', 'bad/name')), null);
  assert.equal(extractModelTransition(event.replace('Orchestrator (Carbon)', SECRET)), null);
  assert.deepEqual(extractModelTransition(`<USER_REQUEST>hi</USER_REQUEST>\n${event}`), {
    fromModel: 'Gemini 4 Argon (High)', toModel: 'Orchestrator (Carbon)',
  });
});

// Exact wording emitted by the Antigravity host (Nov 2026), including its fixed trailing guidance.
const HOST_SWITCH_TAIL = " No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.";
const hostSwitch = (from, to) => '<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-30T21:48:40+08:00.\n</ADDITIONAL_METADATA>\n'
  + `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from ${from} to ${to}.${HOST_SWITCH_TAIL}\n</USER_SETTINGS_CHANGE>`;

test('real host model-switch blocks: first selection, long names and new Gemini codenames (v1.2.2 regression)', () => {
  // First selection of a conversation: `from None to X` must not be dropped.
  assert.deepEqual(extractModelTransition(hostSwitch('None', 'Gemini 4 Neon (Medium)')),
    { fromModel: null, toModel: 'Gemini 4 Neon (Medium)' });
  assert.deepEqual(extractModelTransition(hostSwitch('Auto', 'Claude Opus 5.5 (High)')),
    { fromModel: null, toModel: 'Claude Opus 5.5 (High)' });
  // Real switches exceed 256 chars once the host guidance is appended.
  const long = hostSwitch('Gemini 4 Neon (Medium)', 'Claude Opus 5.5 (High)');
  assert.ok(long.length > 256);
  assert.deepEqual(extractModelTransition(long),
    { fromModel: 'Gemini 4 Neon (Medium)', toModel: 'Claude Opus 5.5 (High)' });
  assert.deepEqual(extractModelTransition(hostSwitch('Gemini 4 Argon (High)', 'Gemini 4 Hydrogen (XHigh)')),
    { fromModel: 'Gemini 4 Argon (High)', toModel: 'Gemini 4 Hydrogen (XHigh)' });
  // Codenames not known at release time are still accepted in the bounded Gemini shape.
  for (const name of ['Gemini 4 Neon (XHigh)', 'Gemini 5 Helium (Low)', 'Gemini 3.8 Flash (High)', 'Gemini 3.1 Pro (High)', 'Claude Sonnet 5.5 (Low)', 'Claude Opus 4.6 (Thinking)']) {
    assert.equal(extractModelTransition(hostSwitch('None', name))?.toModel, name);
  }
  // Hardening still holds for the new paths.
  assert.equal(extractModelTransition(hostSwitch('None', SECRET)), null);
  assert.equal(extractModelTransition(hostSwitch('None', '(.+?)')), null);
  assert.equal(extractModelTransition(hostSwitch('bad/name', 'Gemini 4 Neon (High)')), null);
  assert.equal(extractModelTransition(hostSwitch('None', `Gemini ${'x'.repeat(40)}`)), null);
  assert.equal(extractModelTransition(`<USER_REQUEST>quoted:\n${hostSwitch('None', 'Gemini 4 Neon (High)').split('</ADDITIONAL_METADATA>\n')[1]}\n</USER_REQUEST>`), null);
  const oversized = hostSwitch('None', 'Gemini 4 Neon (High)').replace(HOST_SWITCH_TAIL, HOST_SWITCH_TAIL.repeat(4));
  assert.equal(extractModelTransition(oversized), null);
});

test('standalone preload keeps the token out of requests URLs, survives reload and blocks forwarding it off-origin', async () => {
  await withServer(async ({ base, started }) => {
    const js = await (await fetch(base + '/preload.js')).text();
    const memory = new Map();
    const sent = [];
    const load = hash => {
      const window = { location: new URL(base + '/' + hash) };
      runInNewContext(js, {
        window, URL, URLSearchParams, Headers,
        sessionStorage: { getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value) },
        history: { replaceState: (_state, _title, url) => { window.location = new URL(url, base); } },
        fetch: (url, options) => { sent.push({ url, options }); return Promise.resolve({ ok: true }); },
      });
      return window;
    };
    const first = load(`#token=${started.token}`);
    assert.equal(first.location.hash, '');
    await first.sidecar.fetch('/api/metrics');
    assert.equal(sent[0].options.headers.get('X-Sidecar-Token'), started.token);
    assert.equal(sent[0].url.includes(started.token), false);
    const reloaded = load('');
    await reloaded.sidecar.fetch('/api/preferences');
    assert.equal(sent[1].options.headers.get('X-Sidecar-Token'), started.token);
    assert.throws(() => reloaded.sidecar.fetch('https://attacker.invalid/'), /Cross-origin/);
    assert.equal(sent.length, 2);
  });
});

test('managed sidecars protect GET and POST, retain the preload bridge and block SDK agent mutations', async () => {
  let delegated = 0;
  class SidecarApp {
    page() {}
    async run() {
      this.server = createServer((_req, res) => {
        delegated++;
        res.end('official-preload-bridge');
      });
      await new Promise(done => this.server.listen(0, '127.0.0.1', done));
      return this.server;
    }
    close() { return new Promise(done => this.server.close(done)); }
  }
  const env = { ANTIGRAVITY_SIDECAR_WEB_PORT: '0', ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-host-token',
    ANTIGRAVITY_CONVERSATION_ID: CONV_ID, ANTIGRAVITY_PROJECT_ID: 'project-id' };
  await withServer(async ({ base, auth }) => {
    assert.equal((await fetch(base + '/api/preferences')).status, 401);
    assert.equal((await fetch(base + '/api/preferences', { headers: auth })).status, 200);
    assert.equal((await fetch(base + '/api/preferences', { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(base + '/api/preferences', { method: 'POST', headers: { ...auth, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    for (const path of ['/_sidecar/send-message', '/_sidecar/new-conversation']) {
      assert.equal((await fetch(base + path, { method: 'POST', headers: auth, body: '{}' })).status, 404);
    }
    const metadata = await fetch(base + '/_sidecar/get-conversation-metadata', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId: CONV_ID }),
    });
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).response.conversationMetadata.metadata.projectId, 'project-id');
    assert.equal(await (await fetch(base + '/preload.js')).text(), 'official-preload-bridge');
    assert.equal(delegated, 1);
  }, { env, sidecarSdk: { SidecarApp, Response: class {} } });
  await assert.rejects(startServer({ env: { ANTIGRAVITY_SIDECAR_WEB_PORT: '1' } }), /token is required/);
});

test('purge refuses unrelated directories and symlinks before uninstalling, but accepts owned data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-purge-security-'));
  try {
    const dataDir = join(dir, 'unrelated');
    const installDir = join(dir, 'installed');
    mkdirSync(dataDir);
    mkdirSync(installDir);
    writeFileSync(join(dataDir, 'keep.txt'), 'unrelated data');
    writeFileSync(join(installDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-monitor' }));
    const run = path => spawnSync(process.execPath, ['scripts/install.mjs', 'uninstall', '--purge-data'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, AGY_PLUGIN_INSTALL_DIR: installDir, PLUGIN_DATA: path },
    });
    assert.notEqual(run(dataDir).status, 0);
    assert.equal(existsSync(join(dataDir, 'keep.txt')), true);
    assert.equal(existsSync(installDir), true);
    assert.throws(() => ensurePrivateDataDirectory(dataDir), /unowned/);
    const owned = join(dir, 'owned');
    ensurePrivateDataDirectory(owned);
    assert.equal(statSync(join(owned, DATA_MARKER)).mode & 0o777, 0o600);
    const alias = join(dir, 'alias');
    symlinkSync(owned, alias, 'dir');
    assert.notEqual(run(alias).status, 0);
    assert.equal(existsSync(owned), true);
    assert.equal(run(owned).status, 0);
    assert.equal(existsSync(owned), false);
    assert.equal(existsSync(installDir), false);
    assert.throws(() => assertSafeDirectoryLocation(ROOT), /protected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
