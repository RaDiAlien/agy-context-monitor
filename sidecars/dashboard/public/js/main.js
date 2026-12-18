// AGY Context Monitor dashboard entry (ES module). Data flow + routing; views live in /js/.
import { applyStaticTexts, fmt, getLocale, setLocale, t, isZh } from './i18n.js';
import { $, configureNumbers, displayModel, el, formatRelative, mount, AGENT_MODEL_LABEL } from './format.js';
import { hideTip } from './charts.js';
import { renderOverview, tickOverview } from './view-overview.js';
import { renderCalls } from './view-calls.js';
import { renderSessions } from './view-sessions.js';
import { renderUsage } from './view-usage.js';
import { renderSettings } from './view-settings.js';
import { openExport, openHandoff } from './export.js';

const AUTO_FOLLOW_VAL = '__auto__';
const TABS = ['overview', 'calls', 'sessions', 'usage'];
const hostConvId = window.sidecar?.conversationId || '';
const isFull = window.location.pathname === '/full';

const state = {
  activeTab: 'overview',
  previousTab: 'overview',
  selectedConvId: hostConvId || AUTO_FOLLOW_VAL,
  userPinnedConv: false,
  hostConvId,
  isFull,
  prefs: null,
  metrics: null,
  conversations: [],
  sources: [],
  history: null,
  historyRange: 30,
  historyOffset: 0,
  historyLoadedAt: 0,
  health: null,
  healthLoadedAt: 0,
  workspaceUris: [],
  rendered: { overview: '', calls: '', sessions: '', usage: '', settings: '' },
  view: {
    overview: { compView: 'bar', trend: 'speed', expandedStep: null, showDetails: false },
    calls: { filter: 'all', sortKey: 'stepIndex', sortDir: 'desc', limit: 120, search: '', subView: 'list', toolSort: 'calls' },
    sessions: { kind: 'user', sort: 'recent', limit: 60 },
    usage: { rank: 'model', includeCache: false, stack: 'type', perfSort: 'tps' },
  },
  pollTimer: null,
  tick: 0,
};

// ------------------------------------------------------------------ api

async function apiFetch(url, options) {
  const response = await (window.sidecar?.fetch ? window.sidecar.fetch(url, options) : fetch(url, options));
  const banner = $('connection-status');
  if (!response.ok && (response.status === 401 || response.status >= 500)) {
    banner.textContent = t(response.status === 401 ? 'authRequired' : 'connectionFailed');
    banner.classList.remove('hidden');
  } else if (response.ok) {
    banner.classList.add('hidden');
  }
  return response;
}

async function getJson(url) {
  try {
    const res = await apiFetch(url);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function postJson(url, body) {
  try {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (res.ok || res.status === 409) ? await res.json() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ appearance

function syncHostPolarity() {
  if ((state.prefs?.theme ?? 'auto') !== 'auto') return;
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f6f8fb)';
  document.documentElement.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  const nums = (computed.match(/[\d.]+/g) || []).map(Number);
  if (!nums.length) return;
  let lum;
  if (/^okl(?:ch|ab)\(/i.test(computed)) {
    lum = nums[0] > 1 ? nums[0] / 100 : nums[0];
  } else if (/^lab\(/i.test(computed)) {
    lum = nums[0] / 100;
  } else if (nums.length >= 3) {
    const scale = computed.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  } else {
    return;
  }
  document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
}

const GENERIC_FONTS = new Set([
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy',
  'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded',
  '-apple-system', 'blinkmacsystemfont',
]);

function extractNamedFonts(raw) {
  if (!raw) return '';
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part || /[;{}]/.test(part)) return false;
      const bare = part.replace(/^["']|["']$/g, '').trim().toLowerCase();
      return Boolean(bare) && !GENERIC_FONTS.has(bare);
    })
    .join(', ');
}

function setOptionalVar(root, name, value) {
  const current = root.style.getPropertyValue(name).trim();
  if (value) {
    if (current !== value) root.style.setProperty(name, value);
  } else if (current) {
    root.style.removeProperty(name);
  }
}

function syncHostFonts() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const hostSans = extractNamedFonts(style.getPropertyValue('--font-sans') || style.getPropertyValue('--font-family'));
  const hostMono = extractNamedFonts(style.getPropertyValue('--font-mono'));
  setOptionalVar(root, '--host-font-sans', hostSans);
  setOptionalVar(root, '--host-font-mono', hostMono);
}

function applyAppearance() {
  const root = document.documentElement;
  const prefs = state.prefs || {};
  const uiStyle = prefs.uiStyle === 'classic' ? 'classic' : 'paper';
  root.dataset.uiStyle = uiStyle;
  const theme = prefs.theme ?? 'auto';
  root.dataset.themeMode = theme;
  if (theme === 'auto') {
    syncHostPolarity();
    if (!root.dataset.theme) root.dataset.theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } else {
    root.dataset.theme = theme;
  }
  syncHostFonts();
  root.dataset.font = prefs.fontScale ?? 'md';
  root.dataset.fontFamily = prefs.fontFamily ?? 'auto';
  configureNumbers(prefs);
  root.dataset.layout = isFull ? 'full' : 'pane';
  const privacyOn = prefs.privacyMode === true;
  root.dataset.privacy = privacyOn ? 'on' : 'off';
  const privBtn = $('btn-privacy');
  if (privBtn) {
    privBtn.classList.toggle('active', privacyOn);
    privBtn.setAttribute('aria-pressed', String(privacyOn));
    privBtn.title = t(privacyOn ? 'privacyModeOn' : 'privacyModeOff');
  }
}

new MutationObserver(() => { syncHostPolarity(); syncHostFonts(); }).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
window.addEventListener('message', (event) => {
  if (event?.data?.type === 'theme-change') requestAnimationFrame(() => { syncHostPolarity(); syncHostFonts(); rerender(true); });
});

// ------------------------------------------------------------------ actions (shared with views)

const actions = {
  selectConversation(convId, { switchTo = 'overview' } = {}) {
    state.selectedConvId = convId || AUTO_FOLLOW_VAL;
    state.userPinnedConv = state.selectedConvId !== AUTO_FOLLOW_VAL;
    state.view.overview.expandedStep = null;
    syncConvSelect();
    if (switchTo) switchTab(switchTo);
    refreshMetrics();
  },
  openConversation(convId) {
    if (convId && typeof window.sidecar?.ui?.toggleConversation === 'function') {
      window.sidecar.ui.toggleConversation(convId);
    }
  },
  canOpenConversation() {
    return typeof window.sidecar?.ui?.toggleConversation === 'function';
  },
  async updatePreference(patch) {
    try {
      const res = await apiFetch('/api/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) return;
      const prefs = await res.json();
      const localeChanged = prefs.locale !== getLocale();
      const titlesChanged = state.prefs && prefs.showConversationTitles !== state.prefs.showConversationTitles;
      const privacyChanged = state.prefs && prefs.privacyMode !== state.prefs.privacyMode;
      const budgetChanged = Boolean(patch.dailyBudget);
      const surfacesChanged = Boolean(patch.enabledSurfaces);
      state.prefs = prefs;
      if (localeChanged) {
        setLocale(prefs.locale);
        applyStaticTexts();
      }
      applyAppearance();
      rerender(true);
      if (patch.historyRange) {
        state.historyRange = prefs.historyRange;
        state.historyOffset = 0;
        await refreshHistory(true);
      }
      if (('keepLedger' in patch || surfacesChanged || privacyChanged || budgetChanged) && (state.activeTab === 'usage' || state.history)) {
        await refreshHistory(true);
      }
      syncConvSelect();
      if (localeChanged || titlesChanged || surfacesChanged || privacyChanged) await refreshConversations();
      if (titlesChanged && state.activeTab === 'usage') await refreshHistory(true);
      await refreshMetrics();
      if (state.activeTab === 'settings' || surfacesChanged) await refreshHealth(true);
      rerender(true);
    } catch {
      // Non-fatal; the next poll restores the current view.
    }
  },
  setView(viewName, patch) {
    Object.assign(state.view[viewName], patch);
    rerender(true);
  },
  showCalls(filter = 'all') {
    Object.assign(state.view.calls, { subView: 'list', filter, search: '', limit: 120 });
    switchTab('calls');
    window.scrollTo(0, 0);
  },
  goToStep(stepIndex) {
    Object.assign(state.view.calls, { subView: 'list', filter: 'all', search: `#${stepIndex}`, limit: 120 });
    switchTab('calls');
    window.scrollTo(0, 0);
  },
  openHandoff() {
    openHandoff({ state, getJson, postJson });
  },
  setHistoryOffset(offset) {
    state.historyOffset = Math.max(0, Math.min(520, Math.trunc(offset) || 0));
    refreshHistory(true);
    rerender(true);
  },
  refreshHealth: () => refreshHealth(true),
  rerender: () => rerender(true),
};

// ------------------------------------------------------------------ conversation picker

function showSessionTitles() {
  return state.prefs?.showConversationTitles && !state.prefs?.privacyMode;
}

function conversationLabel(conv) {
  const isHost = conv.conversationId === state.hostConvId;
  const shortId = conv.conversationId.slice(0, 8);
  const when = formatRelative(conv.updatedAtMs);
  if (conv.kind === 'agent') {
    const root = showSessionTitles() && conv.rootTitle ? `「${conv.rootTitle}」` : shortId;
    return `${t('agentPrefix')} · ${root}${when ? ` · ${when}` : ''}`;
  }
  const title = (showSessionTitles() && conv.title) || shortId;
  return `${isHost ? '• ' : ''}${title}${when ? ` · ${when}` : ''}`;
}

function autoFollowLabel() {
  const m = state.metrics;
  const activeTitle = showSessionTitles() && (m?.title || m?.rootTitle);
  return activeTitle ? fmt('autoFollowWithTitle', { title: activeTitle }) : t('autoFollow');
}

function syncConvSelect() {
  const select = $('conv-select');
  const list = state.conversations;
  const previous = state.selectedConvId || state.hostConvId || AUTO_FOLLOW_VAL;
  const mine = list.filter((c) => c.kind !== 'agent').slice(0, 40);
  const agents = list.filter((c) => c.kind === 'agent').slice(0, 20);
  for (const id of [previous, state.hostConvId]) {
    if (!id || id === AUTO_FOLLOW_VAL) continue;
    const conv = list.find((c) => c.conversationId === id);
    if (conv && !mine.includes(conv) && !agents.includes(conv)) (conv.kind === 'agent' ? agents : mine).push(conv);
  }
  const options = [el('option', { value: AUTO_FOLLOW_VAL }, autoFollowLabel())];
  for (const [labelKey, group] of [['groupMine', mine], ['groupAgents', agents]]) {
    if (!group.length) continue;
    options.push(el('optgroup', { label: t(labelKey) },
      group.map((conv) => el('option', { value: conv.conversationId, title: conv.conversationId }, conversationLabel(conv)))));
  }
  mount(select, options);
  if (!state.hostConvId && !state.userPinnedConv) {
    state.selectedConvId = AUTO_FOLLOW_VAL;
  } else if (![...select.options].some((o) => o.value === previous)) {
    state.selectedConvId = select.options[0]?.value ?? AUTO_FOLLOW_VAL;
  }
  select.value = state.selectedConvId;
}

function syncAutoFollowOption() {
  const opt = $('conv-select')?.querySelector(`option[value="${AUTO_FOLLOW_VAL}"]`);
  if (opt) opt.textContent = autoFollowLabel();
}

function syncConvButtons() {
  const data = state.metrics;
  const agent = data?.conversationKind === 'agent';
  const model = data?.model;
  const title = agent ? data.rootTitle : data?.title;
  const showTitle = showSessionTitles();
  const caption = (showTitle && title) || data?.conversationId?.slice(0, 8) || t('autoFollow');
  $('conv-caption').textContent = agent ? `${t('agentPrefix')} · ${caption}` : caption;
  $('conv-select').title = [caption, showTitle && data?.workspace ? fmt('workspaceTip', { ws: data.workspace }) : ''].filter(Boolean).join('\n');
  const name = agent && !model?.detected ? t('agentModel') : displayModel(model?.name);
  $('conv-model').textContent = name.replace(/\s+\((XHigh|High|Medium|Low|Minimal|Max|Thinking|Default)\)$/i, ' · $1')
    + (model?.inferredFromRecent ? t('inferredSuffix') : '');
  $('conv-model').title = model?.inferredFromRecent ? t('inferredTip') : name;
  $('conv-model').parentElement.classList.toggle('hidden', !data?.conversationId);
  const handoff = $('btn-handoff');
  handoff.classList.toggle('hidden', state.activeTab !== 'overview' || !data?.conversationId || agent);
  const urgent = ['elevated', 'high', 'overflow'].includes(data?.context?.pressure);
  handoff.title = urgent ? fmt('handoffUrgent', { pct: Math.round(data.context.usedPercent) }) : t('handoffDesc');
  const followVisible = Boolean(state.hostConvId && state.selectedConvId && state.selectedConvId !== state.hostConvId);
  $('btn-follow-active').classList.toggle('hidden', !followVisible);
  const canJump = Boolean(actions.canOpenConversation() && data?.conversationId && data.conversationId !== state.hostConvId);
  $('btn-jump-conv').classList.toggle('hidden', !canJump);
  const running = data?.sessionTotals?.activeStepStatus && /RUNNING|PENDING|GENERATING/i.test(data.sessionTotals.activeStepStatus);
  const fresh = data?.updatedAtMs && Date.now() - data.updatedAtMs < 15_000;
  const liveCls = `live-dot${running || fresh ? ' live' : ''}`;
  const liveTitle = running || fresh ? t('liveActive') : t('liveIdle');
  for (const dot of document.querySelectorAll('.live-dot')) {
    dot.className = `${liveCls}${dot.classList.contains('ic-classic') ? ' ic-classic' : ''}`;
    dot.title = liveTitle;
  }
}

// ------------------------------------------------------------------ data refresh

async function refreshConversations(force = false) {
  const data = await getJson(force ? '/api/conversations?refresh=1' : '/api/conversations');
  if (!data) return;
  state.conversations = data.conversations || [];
  if (Array.isArray(data.sources)) state.sources = data.sources;
  syncConvSelect();
  if (state.activeTab === 'sessions') rerender();
}

async function refreshMetrics(force = false) {
  const params = [];
  if (state.selectedConvId === AUTO_FOLLOW_VAL) {
    params.push('conversationId=latest');
  } else {
    const targetId = state.selectedConvId || state.hostConvId;
    if (targetId) params.push(`conversationId=${encodeURIComponent(targetId)}`);
  }
  if (force) params.push('refresh=1');
  if (state.workspaceUris.length) params.push(`ws=${encodeURIComponent(state.workspaceUris.join('\n'))}`);
  const query = params.length ? `?${params.join('&')}` : '';
  const data = await getJson(`/api/metrics${query}`);
  if (!data) return;
  const prevTitle = state.metrics?.title ?? null;
  state.metrics = data;
  if (data.preferences) {
    const first = !state.prefs;
    state.prefs = data.preferences;
    if (data.preferences.locale && data.preferences.locale !== getLocale()) {
      setLocale(data.preferences.locale);
      applyStaticTexts();
      syncConvSelect();
    }
    if (first) {
      syncConvSelect();
      state.historyRange = data.preferences.historyRange || 30;
      applyAppearance();
    }
  }
  if ((data.title ?? null) !== prevTitle) syncAutoFollowOption();
  rerender();
}

async function refreshHistory(force = false) {
  const offset = state.historyOffset || 0;
  if (!force && state.history && Date.now() - state.historyLoadedAt < 30_000 && state.history.range?.days === state.historyRange
    && (state.history.range?.offset || 0) === offset) return;
  const data = await getJson(`/api/history?range=${state.historyRange}&offset=${offset}`);
  if (!data) return;
  // Ignore late responses for a period the user already paged away from.
  if (data.range && ((data.range.offset || 0) !== (state.historyOffset || 0) || data.range.days !== state.historyRange)) return;
  state.history = data;
  state.historyLoadedAt = Date.now();
  if (Array.isArray(data.sources)) state.sources = data.sources;
  rerender();
}

async function refreshHealth(force = false) {
  if (!force && state.health && Date.now() - state.healthLoadedAt < 15_000) return;
  const data = await getJson('/api/health');
  if (!data) return;
  state.health = data;
  state.healthLoadedAt = Date.now();
  if (Array.isArray(data.sources)) state.sources = data.sources;
  rerender();
}

// ------------------------------------------------------------------ rendering

function viewKey(tab) {
  const m = state.metrics;
  const common = `${getLocale()}|${JSON.stringify(state.prefs)}|${JSON.stringify(state.view[tab] || {})}|${state.width}`;
  switch (tab) {
    case 'overview':
    case 'calls':
      return `${common}|${m?.conversationId}|${m?.title || ''}|${m?.updatedAtMs}|${m?.sessionTotals?.plannerSteps}|${m?.context?.usedTokens}|${m?.subagents?.members?.length}|${m?.insights?.errorCount}|${m?.steps?.at(-1)?.toolErrors}|${m?.sessionTotals?.activeStepStatus}`;
    case 'sessions':
      return `${common}|${state.conversations.length}|${state.conversations.slice(0, 10).map((c) => `${c.conversationId}:${c.title || ''}:${c.updatedAtMs}`).join(',')}|${state.hostConvId}`;
    case 'usage':
      return `${common}|${state.historyLoadedAt}|${state.historyOffset}`;
    case 'settings':
      return `${common}|${m?.model?.key}|${m?.model?.capacityTokens}|${state.healthLoadedAt}`;
    default:
      return common;
  }
}

function rerender(force = false, { preserveScroll = true } = {}) {
  syncConvButtons();
  const tab = state.activeTab;
  const panel = $(`panel-${tab}`);
  if (!panel) return;
  state.width = Math.round(panel.clientWidth || $('content').clientWidth || 360);
  const key = viewKey(tab);
  if (!force && state.rendered[tab] === key) return;
  state.rendered[tab] = key;
  const ctx = { state, actions, width: state.width };
  hideTip();
  // Preserve viewport & table scroll positions across atomic DOM swaps so clicking buttons never jumps up.
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  const prevTable = panel.querySelector('.table-wrap');
  const tableScroll = prevTable ? { top: prevTable.scrollTop, left: prevTable.scrollLeft } : null;
  const prevHeight = preserveScroll ? panel.offsetHeight : 0;
  if (prevHeight > 0) panel.style.minHeight = `${prevHeight}px`;
  // Keep focus / caret in inputs (e.g. the Calls search box) across re-renders.
  const active = document.activeElement;
  const focusId = active && active.id && panel.contains(active) ? active.id : null;
  const caret = focusId && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
  try {
    switch (tab) {
      case 'overview':
        renderOverview(panel, state.metrics, ctx);
        break;
      case 'calls':
        renderCalls(panel, state.metrics, ctx);
        break;
      case 'sessions':
        renderSessions(panel, state.conversations, ctx);
        break;
      case 'usage':
        renderUsage(panel, state.history, ctx);
        break;
      case 'settings':
        renderSettings(panel, state.metrics, ctx);
        break;
      default:
        break;
    }
    if (focusId) {
      const node = document.getElementById(focusId);
      if (node && node !== document.activeElement) {
        node.focus({ preventScroll: true });
        if (caret && typeof node.setSelectionRange === 'function') {
          try { node.setSelectionRange(caret[0], caret[1]); } catch { /* number inputs */ }
        }
      }
    }
    if (tableScroll) {
      const nextTable = panel.querySelector('.table-wrap');
      if (nextTable) {
        nextTable.scrollTop = tableScroll.top;
        nextTable.scrollLeft = tableScroll.left;
      }
    }
    if (preserveScroll && (window.scrollX !== scrollX || window.scrollY !== scrollY)) {
      window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    }
  } finally {
    if (prevHeight > 0) panel.style.minHeight = '';
    if (preserveScroll && (window.scrollX !== scrollX || window.scrollY !== scrollY)) {
      window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    }
  }
}

function switchTab(tabId) {
  const changed = state.activeTab !== tabId;
  if (tabId !== 'settings') state.previousTab = tabId;
  state.activeTab = tabId;
  document.documentElement.dataset.tab = tabId;
  for (const btn of document.querySelectorAll('.tab')) {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.classList.toggle('active', panel.id === `panel-${tabId}`);
  }
  $('btn-settings').classList.toggle('active', tabId === 'settings');
  if (tabId === 'usage') refreshHistory();
  if (tabId === 'sessions') refreshConversations();
  if (tabId === 'settings') refreshHealth();
  rerender(true, { preserveScroll: !changed });
}

// ------------------------------------------------------------------ polling

function startPolling() {
  stopPolling();
  if (document.visibilityState !== 'visible') return;
  state.pollTimer = setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    state.tick++;
    if (state.tick % 2 === 0) {
      await refreshMetrics();
    }
    if (state.tick % 14 === 0 || (state.activeTab === 'sessions' && state.tick % 6 === 0)) {
      await refreshConversations();
    }
    if (state.activeTab === 'usage' && state.tick % 30 === 0) {
      await refreshHistory(true);
    }
    if (state.activeTab === 'overview') tickOverview(state);
    syncConvButtons();
  }, 1000);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

// ------------------------------------------------------------------ wiring

document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const idx = TABS.indexOf(state.activeTab);
  const next = TABS[(idx + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
  switchTab(next);
  document.querySelector(`.tab[data-tab="${next}"]`)?.focus();
});

$('conv-select').addEventListener('change', (e) => actions.selectConversation(e.target.value, { switchTo: null }));
$('btn-follow-active').addEventListener('click', () => {
  if (!state.hostConvId) return;
  state.userPinnedConv = false;
  actions.selectConversation(state.hostConvId, { switchTo: null });
});
$('btn-jump-conv').addEventListener('click', () => actions.openConversation(state.metrics?.conversationId));
$('btn-privacy').addEventListener('click', () => actions.updatePreference({ privacyMode: !(state.prefs?.privacyMode === true) }));
$('btn-settings').addEventListener('click', () => switchTab(state.activeTab === 'settings' ? state.previousTab : 'settings'));
$('btn-handoff').addEventListener('click', () => actions.openHandoff());
$('btn-export').addEventListener('click', () => openExport({ state, getJson, onHandoff: () => actions.openHandoff() }));
$('btn-refresh').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.classList.add('spin');
  await Promise.all([
    refreshConversations(true),
    refreshMetrics(true),
    state.activeTab === 'usage' ? refreshHistory(true) : null,
    state.activeTab === 'settings' ? refreshHealth(true) : null,
  ]);
  rerender(true);
  setTimeout(() => btn.classList.remove('spin'), 400);
});

let resizeTimer = null;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => rerender(), 120);
}).observe($('content'));

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refreshMetrics();
    startPolling();
  } else {
    stopPolling();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.querySelector('.modal-backdrop')?.remove();
});

// ------------------------------------------------------------------ workspace (official SDK API)

async function initWorkspaces() {
  const sidecar = window.sidecar;
  if (typeof sidecar?.getWorkspaceUris !== 'function') return;
  try {
    const uris = await Promise.race([
      sidecar.getWorkspaceUris(),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    if (Array.isArray(uris)) state.workspaceUris = uris.filter((u) => typeof u === 'string').slice(0, 4);
    sidecar.onWorkspaceChange?.((next) => {
      state.workspaceUris = Array.isArray(next) ? next.filter((u) => typeof u === 'string').slice(0, 4) : [];
      refreshMetrics();
    });
  } catch {
    // Workspace rules are optional; global rules / skills / MCP are still scanned.
  }
}

// ------------------------------------------------------------------ boot

try {
  document.documentElement.dataset.tab = state.activeTab;
  applyAppearance();
  applyStaticTexts();
  if (isZh()) document.documentElement.lang = 'zh-CN';
  refreshConversations().then(() => refreshMetrics());
  initWorkspaces().then(() => { if (state.workspaceUris.length) refreshMetrics(); });
  startPolling();
} catch (err) {
  const banner = $('connection-status');
  if (banner) {
    banner.textContent = `${t('connectionFailed')} (${err?.message || 'init'})`;
    banner.classList.remove('hidden');
  }
}
