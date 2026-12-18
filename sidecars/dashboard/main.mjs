import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAPACITY_PRESETS } from './lib/models.mjs';
import { computeConversationMetrics } from './lib/metrics.mjs';
import {
  isValidConversationId,
  resolvePluginDataDir,
  resolveSidecarSdkUrl,
  resolveTimingsPath,
  resolveTranscriptPath,
} from './lib/paths.mjs';
import { readPreferences, writePreferences } from './lib/preferences.mjs';
import { readConversationHeader, readConversationTranscript, readHookTimings } from './lib/transcript.mjs';
import { computeUsageRollup, computeDailyBudgetStatus, VALID_RANGE_DAYS } from './lib/usage-rollup.mjs';
import { readContextComposition } from './lib/composition.mjs';
import {
  buildContextGrowthAttribution,
  buildHandoffBrief,
  readConversationHandoff,
  readConversationInsights,
  summarizeInsightsForMetrics,
} from './lib/insights.mjs';
import { scanContextSources, splitResidual } from './lib/context-sources.mjs';
import { fetchHostConversationTitles, getCachedHostTitles } from './lib/conversations-api.mjs';
import { computeDataHealth } from './lib/health.mjs';
import { hardenTimingsPermissions } from './lib/storage.mjs';
import { checkRequest, readJsonBody } from './lib/http-security.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const ASSETS_DIR = join(__dirname, '..', '..', 'assets');

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const STANDALONE_PRELOAD_JS = `(() => {
  const params = new URLSearchParams(window.location.search);
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  let token = fragment.get('token') || '';
  try {
    if (token) sessionStorage.setItem('agy-context-monitor-token', token);
    else token = sessionStorage.getItem('agy-context-monitor-token') || '';
  } catch { /* Per-tab persistence is optional. */ }
  if (fragment.has('token')) {
    fragment.delete('token');
    history.replaceState(null, '', window.location.pathname + window.location.search + (fragment.size ? '#' + fragment : ''));
  }
  window.sidecar = window.sidecar || {
    conversationId: params.get('conversationId') || '',
    projectId: '',
    fetch(url, opts = {}) {
      const target = new URL(url, window.location.href);
      if (target.origin !== window.location.origin) throw new Error('Cross-origin request blocked');
      const headers = new Headers(opts.headers || {});
      if (token) headers.set('X-Sidecar-Token', token);
      if (opts.body !== undefined && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(url, { ...opts, headers, redirect: 'error' });
    },
    getWorkspaceUris() { return []; },
    onWorkspaceChange() {},
  };
})();\n`;

function loadStaticFile(baseDir, filename, contentType, extraHeaders = {}) {
  const fullPath = join(baseDir, filename);
  if (!existsSync(fullPath)) {
    return {
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      headers: SECURITY_HEADERS,
      body: 'Not Found',
    };
  }
  return {
    status: 200,
    contentType,
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
    body: readFileSync(fullPath, 'utf8'),
  };
}

const APP_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
})();

const MODULE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}\.js$/;
const MAX_SUBAGENT_MEMBERS = 40;
const MAX_RANGE_OFFSET = 520;
const MAX_STEP_TOOL_NAMES = 12;

function createWorkspaceMasker(zh = true) {
  const map = new Map();
  return (name) => {
    if (!name) return name;
    if (!map.has(name)) {
      const idx = map.size + 1;
      map.set(name, zh ? `项目 ${idx}` : `Project ${idx}`);
    }
    return map.get(name);
  };
}

/**
 * Enrich computed metrics with transcript insights (tools, hogs, thinking, growth attribution)
 * and the Turn-0 rules / skills / MCP breakdown of the composition residual.
 */
function attachInsights(metrics, transcriptPath, wsParam, env, { privacyMode = false } = {}) {
  const insights = readConversationInsights(transcriptPath);
  metrics.insights = summarizeInsightsForMetrics(insights, {
    usedTokens: metrics.context?.usedTokens || 0,
    outputTokens: metrics.sessionTotals?.outputTokens || 0,
    justCompacted: Boolean(metrics.context?.justCompacted),
  });
  if (insights && metrics.insights) {
    metrics.insights.growth = buildContextGrowthAttribution(insights, metrics.steps, metrics.checkpoints);
    if (privacyMode && Array.isArray(metrics.insights.hogs)) {
      metrics.insights.hogs = metrics.insights.hogs.map((h) => ({ ...h, label: '' }));
    }
  }
  if (insights) {
    for (const row of metrics.steps || []) {
      const info = insights.stepInfo.get(row.stepIndex);
      if (!info) continue;
      row.tools = info.tools.slice(0, MAX_STEP_TOOL_NAMES);
      if (!privacyMode && info.toolLabel) row.toolLabel = info.toolLabel;
      row.toolErrors = info.errors;
      if (info.errors) {
        // Keep the legacy total, including ERROR_MESSAGE, distinct from matched tool results.
        row.toolFailureCount = info.failedTools.length;
        row.failedTools = [...new Set(info.failedTools)].slice(0, MAX_STEP_TOOL_NAMES);
      }
      row.resultTokens = info.resultTokens;
      row.toolMs = info.toolMs || null;
      row.thinkingTokens = info.thinkingTokens;
    }
  }
  const workspacePaths = typeof wsParam === 'string' && wsParam ? wsParam.split('\n') : [];
  const sources = scanContextSources({ env, workspacePaths });
  metrics.contextSources = privacyMode && sources
    ? {
        ...sources,
        rules: (sources.rules || []).map((r, i) => ({ ...r, name: `Rule ${i + 1}` })),
      }
    : sources;
  if (metrics.composition?.items) {
    const residual = metrics.composition.items.find((it) => it.key === 'systemAndTools');
    metrics.composition.residual = splitResidual(residual?.tokens || 0, sources);
  }
}

/** Browser ES modules under `public/js/` (flat, lowercase names only). */
function listModuleFiles() {
  try {
    return readdirSync(join(PUBLIC_DIR, 'js')).filter((name) => MODULE_NAME_RE.test(name));
  } catch {
    return [];
  }
}

/** Every static path the dashboard serves (page routes + assets + browser modules). */
export function listPagePaths() {
  return ['/', '/full', '/styles.css', '/app.js', '/logo.svg', ...listModuleFiles().map((name) => `/js/${name}`)];
}

function jsonReply(status, payload) {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: SECURITY_HEADERS,
    body: JSON.stringify(payload),
  };
}

function resolveSingleTitle(convId, transcriptPath, hostTitles) {
  if (!convId) return { title: null, titleSource: null };
  const hostEntry = hostTitles?.get?.(convId);
  if (hostEntry?.title) {
    return { title: hostEntry.title, titleSource: hostEntry.source };
  }
  const header = readConversationHeader(transcriptPath);
  return { title: header.title ?? null, titleSource: header.title ? 'transcript' : null };
}

/**
 * Pure request handler factory decoupled from HTTP/Sidecar transport for clean testing.
 */
export function createDashboardService({ env = process.env } = {}) {
  // Migrate any legacy 0644 timing files to 0600 once per service instance.
  let migrationResult = null;
  try {
    migrationResult = hardenTimingsPermissions(join(resolvePluginDataDir(env), 'timings'));
  } catch {
    migrationResult = null;
  }

  return {
    getPage(pathname) {
      if (typeof pathname === 'string' && pathname.startsWith('/js/')) {
        const name = pathname.slice(4);
        if (MODULE_NAME_RE.test(name) && listModuleFiles().includes(name)) {
          return loadStaticFile(join(PUBLIC_DIR, 'js'), name, 'application/javascript; charset=utf-8');
        }
      }
      switch (pathname) {
        case '/':
        case '/full':
          return loadStaticFile(PUBLIC_DIR, 'index.html', 'text/html; charset=utf-8', {
            'Content-Security-Policy': CSP_HEADER,
          });
        case '/styles.css':
          return loadStaticFile(PUBLIC_DIR, 'styles.css', 'text/css; charset=utf-8');
        case '/app.js':
          return loadStaticFile(PUBLIC_DIR, 'app.js', 'application/javascript; charset=utf-8');
        case '/logo.svg':
          return loadStaticFile(ASSETS_DIR, 'logo.svg', 'image/svg+xml');
        default:
          return {
            status: 404,
            contentType: 'text/plain; charset=utf-8',
            headers: SECURITY_HEADERS,
            body: 'Not Found',
          };
      }
    },

    getMetrics(query = {}) {
      let explicitConv = null;
      const forceAutoFollow = query.autoFollow === '1' || query.conversationId === 'latest';
      if (query.conversationId !== undefined && query.conversationId !== '' && query.conversationId !== 'latest') {
        if (!isValidConversationId(query.conversationId)) {
          return jsonReply(400, { error: 'invalid_conversation_id' });
        }
        explicitConv = query.conversationId.trim();
      }

      const prefs = readPreferences(env);
      const privacyMode = prefs.privacyMode === true;
      const showTitles = prefs.showConversationTitles === true && !privacyMode;
      const hostTitles = showTitles ? getCachedHostTitles(env) : null;
      // Skip reading all conversation headers during high-frequency polling; only resolve the selected conversation's title below.
      const rollup = computeUsageRollup({
        env,
        persistCache: true,
        keepLedger: prefs.keepLedger,
        withHeaders: false,
        capacityOverrides: prefs.capacityOverrides,
        enabledSurfaces: prefs.enabledSurfaces,
      });
      const envConv = isValidConversationId(env.ANTIGRAVITY_CONVERSATION_ID)
        ? env.ANTIGRAVITY_CONVERSATION_ID.trim()
        : null;
      // Auto-follow prefers the newest user-started conversation over background subagents.
      const newestUserConv = rollup.conversations.find((c) => c.kind === 'user') ?? rollup.conversations[0];
      const convId = explicitConv
        ?? (forceAutoFollow
          ? (newestUserConv?.conversationId ?? envConv ?? null)
          : (envConv ?? newestUserConv?.conversationId ?? null));

      const dailyBudget = computeDailyBudgetStatus(prefs.dailyBudget, rollup.totals);

      if (!convId) {
        const empty = computeConversationMetrics({
          conversationId: null,
          transcript: { exists: false, steps: [], transitions: [], checkpoints: [] },
          timings: { exists: false, windows: [] },
          capacityOverrides: prefs.capacityOverrides,
          calibration: rollup.calibration,
          alertThresholds: prefs.alertThresholds,
        });
        return jsonReply(200, {
          ...empty,
          dailyBudget,
          preferences: prefs,
          capacityPresets: CAPACITY_PRESETS,
          appVersion: APP_VERSION,
        });
      }

      const transcriptPath = resolveTranscriptPath(convId, env);
      const transcript = readConversationTranscript(transcriptPath);
      const timings = readHookTimings(resolveTimingsPath(convId, env));
      const convMeta = rollup.conversations.find((c) => c.conversationId === convId);
      const subagentTree = rollup.subagentsByRoot?.[convId]
        ? { ...rollup.subagentsByRoot[convId], rootConversationId: convId }
        : (convMeta?.kind === 'agent'
          ? {
              rootConversationId: convMeta.rootConversationId ?? null,
              parentConversationId: convMeta.parentId ?? transcript.parentId ?? null,
            }
          : null);

      const metrics = computeConversationMetrics({
        conversationId: convId,
        transcript,
        timings,
        capacityOverrides: prefs.capacityOverrides,
        calibration: rollup.calibration,
        alertThresholds: prefs.alertThresholds,
        subagents: subagentTree,
        fallbackModel: convMeta?.model
          ? { name: convMeta.model, inferred: Boolean(convMeta.modelInferred), source: convMeta.modelSource }
          : null,
        composition: readContextComposition(transcriptPath),
        subagentMembers: rollup.conversations
          .filter((c) => c.kind === 'agent' && (c.rootConversationId === convId || c.parentId === convId))
          .slice(0, MAX_SUBAGENT_MEMBERS)
          .map((c) => ({
            conversationId: c.conversationId,
            parentId: c.parentId ?? null,
            model: c.model,
            modelInferred: Boolean(c.modelInferred),
            updatedAtMs: c.updatedAtMs,
            stepCount: c.stepCount,
            freshTokens: c.freshTokens,
            totalTokens: c.totalTokens,
            contextUsedTokens: c.contextUsedTokens,
            contextPercent: c.contextPercent,
            estimatedCostUsd: c.estimatedCostUsd,
          })),
      });
      if (!metrics.workspace && convMeta?.workspace) {
        metrics.workspace = convMeta.workspace;
      }
      if (privacyMode && metrics.workspace) {
        metrics.workspace = prefs.locale === 'zh-CN' ? '项目（已隐藏）' : 'Workspace (hidden)';
      }
      if (!metrics.surface && convMeta?.surface) {
        metrics.surface = convMeta.surface;
      }
      attachInsights(metrics, transcriptPath, query.ws, env, { privacyMode });

      let title = null;
      let titleSource = null;
      let rootTitle = null;
      if (showTitles) {
        const resolvedTitle = resolveSingleTitle(convId, transcriptPath, hostTitles);
        title = resolvedTitle.title;
        titleSource = resolvedTitle.titleSource;
        const rootId = convMeta?.rootConversationId ?? null;
        if (rootId && rootId !== convId) {
          rootTitle = resolveSingleTitle(rootId, resolveTranscriptPath(rootId, env), hostTitles).title;
        }
      }

      return jsonReply(200, {
        ...metrics,
        title,
        titleSource,
        rootTitle,
        dailyBudget,
        preferences: prefs,
        capacityPresets: CAPACITY_PRESETS,
        appVersion: APP_VERSION,
      });
    },

    getConversations() {
      const prefs = readPreferences(env);
      const privacyMode = prefs.privacyMode === true;
      const showTitles = prefs.showConversationTitles === true && !privacyMode;
      const hostTitles = showTitles ? getCachedHostTitles(env) : null;
      const rollup = computeUsageRollup({
        env,
        persistCache: true,
        keepLedger: prefs.keepLedger,
        withHeaders: showTitles,
        hostTitles,
        capacityOverrides: prefs.capacityOverrides,
        enabledSurfaces: prefs.enabledSurfaces,
      });
      let conversations = rollup.conversations;
      if (privacyMode) {
        const maskWs = createWorkspaceMasker(prefs.locale === 'zh-CN');
        conversations = conversations.map((c) => ({
          ...c,
          workspace: c.workspace ? maskWs(c.workspace) : null,
        }));
      }
      return jsonReply(200, {
        conversations,
        sources: rollup.sources,
      });
    },

    getHistory(query = {}) {
      const requested = query.range === undefined || query.range === '' ? 30 : Number(query.range);
      if (!VALID_RANGE_DAYS.includes(requested)) {
        return jsonReply(400, { error: 'invalid_range' });
      }
      const offset = query.offset === undefined || query.offset === '' ? 0 : Number(query.offset);
      if (!Number.isInteger(offset) || offset < 0 || offset > MAX_RANGE_OFFSET) {
        return jsonReply(400, { error: 'invalid_offset' });
      }
      const prefs = readPreferences(env);
      const privacyMode = prefs.privacyMode === true;
      const showTitles = prefs.showConversationTitles === true && !privacyMode;
      const hostTitles = showTitles ? getCachedHostTitles(env) : null;
      const { conversations, calibration, subagentsByRoot, diagnostics, ...rest } = computeUsageRollup({
        env,
        persistCache: true,
        rangeDays: requested,
        rangeOffset: offset,
        keepLedger: prefs.keepLedger,
        withHeaders: showTitles,
        hostTitles,
        enabledSurfaces: prefs.enabledSurfaces,
      });
      const dailyBudget = computeDailyBudgetStatus(prefs.dailyBudget, rest.totals);
      if (privacyMode) {
        const maskWs = createWorkspaceMasker(prefs.locale === 'zh-CN');
        const maskedByWorkspace = (rest.byWorkspace || []).map((w) => ({ ...w, workspace: maskWs(w.workspace) }));
        const maskedRange = rest.range
          ? {
              ...rest.range,
              byWorkspace: (rest.range.byWorkspace || []).map((w) => ({ ...w, workspace: maskWs(w.workspace) })),
              sessions: (rest.range.sessions || []).map((s) => ({
                ...s,
                title: null,
                workspace: s.workspace ? maskWs(s.workspace) : null,
              })),
            }
          : rest.range;
        return jsonReply(200, {
          ...rest,
          byWorkspace: maskedByWorkspace,
          range: maskedRange,
          dailyBudget,
          conversationCount: conversations.length,
        });
      }
      return jsonReply(200, { ...rest, dailyBudget, conversationCount: conversations.length });
    },

    getHealth() {
      const prefs = readPreferences(env);
      const rollup = computeUsageRollup({
        env,
        persistCache: true,
        keepLedger: prefs.keepLedger,
        withHeaders: false,
        capacityOverrides: prefs.capacityOverrides,
        enabledSurfaces: prefs.enabledSurfaces,
      });
      return jsonReply(200, computeDataHealth({ env, rollup, prefs, migrationResult }));
    },

    getHandoff(query = {}) {
      if (!isValidConversationId(query.conversationId)) {
        return jsonReply(400, { error: 'invalid_conversation_id' });
      }
      const convId = query.conversationId.trim();
      const transcriptPath = resolveTranscriptPath(convId, env);
      const handoffData = readConversationHandoff(transcriptPath);
      if (!handoffData) return jsonReply(404, { error: 'not_found' });
      const metricsReply = this.getMetrics({ conversationId: convId });
      const metrics = metricsReply.status === 200 ? JSON.parse(metricsReply.body) : null;
      const prefs = readPreferences(env);
      const privacyLocked = prefs.privacyMode === true;
      // Default GET always returns fully redacted markdown and NEVER exposes raw `segments.original`.
      const brief = buildHandoffBrief(handoffData, metrics, {
        zh: prefs.locale === 'zh-CN',
        title: privacyLocked ? null : (metrics?.title ?? metrics?.rootTitle ?? null),
        redact: true,
        privacyMode: privacyLocked,
      });
      return jsonReply(200, {
        conversationId: convId,
        revision: brief.revision,
        markdown: brief.markdown,
        redactedByDefault: true,
        privacyLocked,
        restoredIds: [],
        redaction: brief.redaction,
      });
    },

    restoreHandoff(body = {}) {
      if (!isValidConversationId(body?.conversationId)) {
        return jsonReply(400, { error: 'invalid_conversation_id' });
      }
      const prefs = readPreferences(env);
      if (prefs.privacyMode === true) {
        return jsonReply(403, { error: 'privacy_mode_active' });
      }
      const restoreIds = Array.isArray(body.restoreIds)
        ? body.restoreIds.filter((id) => typeof id === 'string' && /^[scp]_[a-f0-9]{16}$/.test(id)).slice(0, 200)
        : [];
      const expectedRevision = typeof body.revision === 'string' && /^[a-f0-9]{16}$/.test(body.revision)
        ? body.revision
        : null;
      const convId = body.conversationId.trim();
      const transcriptPath = resolveTranscriptPath(convId, env);
      const handoffData = readConversationHandoff(transcriptPath);
      if (!handoffData) return jsonReply(404, { error: 'not_found' });
      const metricsReply = this.getMetrics({ conversationId: convId });
      const metrics = metricsReply.status === 200 ? JSON.parse(metricsReply.body) : null;
      const brief = buildHandoffBrief(handoffData, metrics, {
        zh: prefs.locale === 'zh-CN',
        title: metrics?.title ?? metrics?.rootTitle ?? null,
        redact: true,
        restoreIds,
        expectedRevision,
        privacyMode: false,
      });
      if (brief.stale) {
        return jsonReply(409, {
          error: 'handoff_stale',
          revision: brief.revision,
        });
      }
      return jsonReply(200, {
        conversationId: convId,
        revision: brief.revision,
        markdown: brief.markdown,
        redactedByDefault: true,
        privacyLocked: false,
        restoredIds: brief.restoredIds,
        redaction: brief.redaction,
      });
    },

    getPreferences() {
      return jsonReply(200, readPreferences(env));
    },

    updatePreferences(body = {}) {
      const next = writePreferences(body, env);
      return jsonReply(200, next);
    },
  };
}

async function loadSidecarSdk(env) {
  try {
    return await import('sidecar_sdk');
  } catch {
    const fallbackPath = resolveSidecarSdkUrl(env);
    if (!fallbackPath) {
      throw new Error('Unable to resolve sidecar_sdk module.');
    }
    return await import(pathToFileURL(fallbackPath).href);
  }
}

function toSdkResponse(ResponseClass, result) {
  return new ResponseClass(result.body, {
    status: result.status,
    contentType: result.contentType,
    headers: result.headers,
  });
}

/**
 * Start either the official `SidecarApp` server (when managed by Antigravity)
 * or a localhost-only standalone HTTP server for local preview and testing.
 */
export async function startServer({ env = process.env, port, sidecarSdk } = {}) {
  const service = createDashboardService({ env });
  const managed = Boolean(env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  const token = managed ? env.ANTIGRAVITY_SIDECAR_UI_TOKEN : randomBytes(32).toString('hex');
  if (typeof token !== 'string' || !token.trim() || token.length > 512) {
    throw new Error('A sidecar UI token is required; refusing to serve unauthenticated APIs.');
  }

  if (managed) {
    const { SidecarApp, Response: SdkResponse } = sidecarSdk ?? await loadSidecarSdk(env);
    const app = new SidecarApp();

    for (const path of listPagePaths()) {
      app.page(path, () => toSdkResponse(SdkResponse, service.getPage(path)));
    }

    const server = await app.run();
    // Reuse the official preload/UI bridge, with our guard in front of *every* API.
    // Only /preload.js is delegated: unused SDK send-message/new-conversation APIs stay unreachable.
    if (!server?.listeners || !server?.removeAllListeners || !server?.on) {
      await app.close();
      throw new Error('Unsupported sidecar SDK HTTP transport; refusing unguarded access.');
    }
    const sdkHandlers = server.listeners('request');
    server.removeAllListeners('request');
    server.on('request', createHttpHandler({ service, token, env, server, standalone: false,
      preload: (req, res) => Promise.all(sdkHandlers.map((handler) => handler.call(server, req, res))),
    }));
    configureServer(server);
    return { mode: 'sidecar', app, server };
  }

  const listenPort = port !== undefined ? port : Number(env.PORT || 4789);
  const server = createServer();
  server.on('request', createHttpHandler({ service, token, env, server, standalone: true }));
  configureServer(server);

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });

  const actualPort = server.address().port;
  return { mode: 'standalone', server, port: actualPort, token,
    url: `http://127.0.0.1:${actualPort}/#token=${token}` };
}

function configureServer(server) {
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
}

function createHttpHandler({ service, token, env, server, standalone, preload }) {
  return async (req, res) => {
    const sendReply = (reply) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(reply.status, { 'Content-Type': reply.contentType, ...reply.headers });
      res.end(reply.body);
    };
    try {
      const checked = checkRequest(req, { token, port: server.address()?.port, standalone });
      if (checked.error) {
        req.resume();
        return sendReply(jsonReply(checked.status, { error: checked.error }));
      }
      const { url } = checked;

      if (req.method === 'GET' && url.pathname === '/preload.js') {
        if (preload) {
          for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
          return await preload(req, res);
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          ...SECURITY_HEADERS,
        });
        res.end(STANDALONE_PRELOAD_JS);
        return;
      }

      if (req.method === 'GET' && listPagePaths().includes(url.pathname)) {
        const page = service.getPage(url.pathname);
        if (standalone && (url.pathname === '/' || url.pathname === '/full')) {
          page.headers['Content-Security-Policy'] += "; frame-ancestors 'none'";
          page.headers['X-Frame-Options'] = 'DENY';
        }
        res.writeHead(page.status, { 'Content-Type': page.contentType, ...page.headers });
        res.end(page.body);
        return;
      }

      if (req.method === 'GET') {
        const query = Object.fromEntries(url.searchParams.entries());
        if (url.pathname === '/api/metrics' || url.pathname === '/api/conversations' || url.pathname === '/api/history') {
          const prefsNow = readPreferences(env);
          if (prefsNow.showConversationTitles && !prefsNow.privacyMode) {
            await fetchHostConversationTitles(env, { force: query.refresh === '1' });
          }
        }
        if (url.pathname === '/api/metrics') return sendReply(service.getMetrics(query));
        if (url.pathname === '/api/conversations') return sendReply(service.getConversations());
        if (url.pathname === '/api/history') return sendReply(service.getHistory(query));
        if (url.pathname === '/api/health') return sendReply(service.getHealth());
        if (url.pathname === '/api/preferences') return sendReply(service.getPreferences());
        if (url.pathname === '/api/handoff') return sendReply(service.getHandoff(query));
      }

      if (req.method === 'POST' && url.pathname === '/api/preferences') {
        const parsed = await readJsonBody(req);
        return sendReply(service.updatePreferences(parsed));
      }

      if (req.method === 'POST' && url.pathname === '/api/handoff') {
        const parsed = await readJsonBody(req);
        return sendReply(service.restoreHandoff(parsed));
      }

      if (!standalone && req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') {
        const parsed = await readJsonBody(req);
        if (!isValidConversationId(parsed.conversationId)
            || (env.ANTIGRAVITY_CONVERSATION_ID && parsed.conversationId !== env.ANTIGRAVITY_CONVERSATION_ID)) {
          return sendReply(jsonReply(400, { error: 'invalid_conversation_id' }));
        }
        // The official preload only needs projectId. Do not expose titles or invoke agentapi.
        return sendReply(jsonReply(200, { response: { conversationMetadata: {
          metadata: { projectId: env.ANTIGRAVITY_PROJECT_ID || '' },
        } } }));
      }

      sendReply(jsonReply(404, { error: 'not_found' }));
    } catch (err) {
      req.resume();
      sendReply(jsonReply(err.status || 500, { error: err.publicError || 'internal_error' }));
    }
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  startServer()
    .then((started) => {
      if (started.mode === 'standalone') {
        console.log(`AGY Context Monitor standalone dashboard: ${started.url}`);
      }
    })
    .catch((err) => {
      console.error('Failed to start AGY Context Monitor sidecar:', err);
      process.exit(1);
    });
}
