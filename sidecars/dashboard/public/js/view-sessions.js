// Sessions tab: recent conversations with context fill, tokens, cost; inspect or open.
import { t, fmt } from './i18n.js';
import { el, formatRelative, formatTokens, formatUsd, mount, shortModel, AGENT_MODEL_LABEL } from './format.js';
import { attachTip, mdIcon } from './charts.js';

const SORTS = {
  recent: (a, b) => b.updatedAtMs - a.updatedAtMs,
  context: (a, b) => (b.contextPercent || 0) - (a.contextPercent || 0),
  tokens: (a, b) => (b.freshTokens || 0) - (a.freshTokens || 0),
  cost: (a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0),
};

function pressureOf(pct) {
  if (pct > 100) return 'overflow';
  if (pct >= 80) return 'high';
  if (pct >= 65) return 'elevated';
  return 'healthy';
}

export function renderSessions(container, conversations, ctx) {
  const view = ctx.state.view.sessions;
  const list = conversations || [];
  const selectedId = ctx.state.metrics?.conversationId;
  const counts = {
    user: list.filter((c) => c.kind !== 'agent').length,
    agent: list.filter((c) => c.kind === 'agent').length,
    all: list.length,
  };
  const filtered = list
    .filter((c) => (view.kind === 'all' ? true : view.kind === 'agent' ? c.kind === 'agent' : c.kind !== 'agent'))
    .sort(SORTS[view.sort] || SORTS.recent);
  const shown = filtered.slice(0, view.limit);

  const kindLabels = t('sessionKinds');
  const controls = el('div.toolbar',
    el('div.seg-control',
      ...['user', 'agent', 'all'].map((k) => el(`button.seg-btn${view.kind === k ? '.active' : ''}`, {
        type: 'button', onclick: () => ctx.actions.setView('sessions', { kind: k, limit: 60 }),
      }, kindLabels[k], el('span.count', String(counts[k]))))),
    el('label.select-wrap',
      el('span.sr-only', t('sortBy')),
      (() => {
        const sel = el('select.select-sm', { onchange: (e) => ctx.actions.setView('sessions', { sort: e.target.value }) },
          ...Object.keys(SORTS).map((k) => el('option', { value: k }, t('sessionSorts')[k])));
        sel.value = view.sort;
        return sel;
      })()),
  );

  const rows = shown.map((c) => {
    const isHost = c.conversationId === ctx.state.hostConvId;
    const pct = Number(c.contextPercent) || 0;
    const pressure = pressureOf(pct);
    const shortId = c.conversationId.slice(0, 8);
    const hasTitle = Boolean(c.kind === 'agent' ? c.rootTitle : c.title);
    const title = c.kind === 'agent'
      ? `${t('agentPrefix')} · ${c.rootTitle ? `「${c.rootTitle}」` : (c.rootConversationId || c.parentId || c.conversationId).slice(0, 8)}`
      : (c.title || shortId);
    const chips = [
      c.model && c.model !== AGENT_MODEL_LABEL ? el('span.chip', shortModel(c.model), c.modelInferred ? ' *' : '') : null,
      c.workspace ? el('span.chip', el('span.chip-icon', mdIcon('folder', 12)), c.workspace) : null,
      c.surface && c.surface !== 'desktop' ? el('span.chip.chip-muted', c.surface.toUpperCase()) : null,
      c.subagentCount > 0 ? el('span.chip.chip-info', mdIcon('subagent', 12), String(c.subagentCount)) : null,
      c.compactions > 0 ? el('span.chip.chip-muted', mdIcon('compress', 12), String(c.compactions)) : null,
    ];
    const row = el(`div.session${c.conversationId === selectedId ? '.selected' : ''}`, {
      role: 'button',
      tabindex: 0,
      onclick: () => ctx.actions.selectConversation(c.conversationId),
      onkeydown: (e) => { if (e.key === 'Enter') ctx.actions.selectConversation(c.conversationId); },
    },
    el('div.session-top',
      el('span.session-title', { title }, isHost ? el('span.star', mdIcon('star', 13)) : null, title, hasTitle ? el('span.session-id.mono', ` ${shortId}`) : null),
      el('span.session-time', formatRelative(c.updatedAtMs)),
    ),
    el('div.chip-row', ...chips),
    el('div.session-bottom',
      el('div.mini-meter', { class: `pressure-${pressure}` },
        el('span.mini-meter-fill', { style: { width: `${Math.min(100, pct)}%` } })),
      el('span.session-pct.num', `${pct.toFixed(0)}%`),
      el('span.session-stats.num', `${formatTokens(c.freshTokens || 0)} · ${formatUsd(c.estimatedCostUsd)}`),
      ctx.actions.canOpenConversation()
        ? el('button.mini-btn.mini-btn-text', {
          type: 'button',
          title: t('openConv'),
          onclick: (e) => { e.stopPropagation(); ctx.actions.openConversation(c.conversationId); },
        }, mdIcon('open', 14))
        : null,
    ));
    attachTip(row, fmt('sessionTip', {
      id: c.conversationId,
      ctx: formatTokens(c.contextUsedTokens || 0),
      cap: formatTokens(c.capacityTokens || 0),
      calls: c.stepCount || 0,
      hit: c.cacheHitRate ?? 0,
    }));
    return row;
  });

  const more = filtered.length > shown.length
    ? el('button.more-btn', { type: 'button', onclick: () => ctx.actions.setView('sessions', { limit: view.limit + 60 }) },
      fmt('showMore', { n: filtered.length - shown.length }))
    : null;

  const titlesOn = ctx.state.prefs?.showConversationTitles === true;
  const heading = el('h3.card-title.has-tip', t('sessionsTitle'));
  attachTip(heading, titlesOn ? t('sessionsHint') : t('sessionsHintNoTitles'));
  mount(container,
    el('section.card.card-flush',
      el('header.card-head',
        heading,
        el('div.head-actions',
          !titlesOn ? el('button.mini-btn', { type: 'button', onclick: () => ctx.actions.updatePreference({ showConversationTitles: true }) }, t('enableTitles')) : null,
          el('span.badge.num', String(list.length)),
        ),
      ),
      controls,
      rows.length ? el('div.session-list', rows) : el('div.empty.empty-sm', t('noSessions')),
      more,
    ));
}
