// Overview tab: context ring, stat tiles, composition, subagents, speed trend.
import { t, fmt } from './i18n.js';
import {
  CATEGORY_COLORS, displayModel, el, formatClock, formatDuration, formatPercent, formatRelative, formatTokens, formatUsd, mount, shortModel,
} from './format.js';
import { attachTip, lineChart, ring, segBar, svg, waffle } from './charts.js';

const SOURCE_KEYS = {
  'checkpoint-calibrated': 'srcCheckpoint',
  'effective-model': 'srcEffective',
  'observed-growth': 'srcGrowth',
  'observed-floor': 'srcFloor',
  preset: 'srcPreset',
  default: 'srcDefault',
};

function emptyState() {
  return el('div.empty', el('div.empty-icon', '◌'), el('div', t('noConversation')));
}

function chip(text, { tone = '', tip = null, icon = null } = {}) {
  const node = el(`span.chip${tone ? `.chip-${tone}` : ''}`, icon ? el('span.chip-icon', icon) : null, text);
  if (tip) attachTip(node, tip);
  return node;
}

function card(title, { right = null, cls = '', id = null } = {}, ...body) {
  return el(`section.card${cls ? `.${cls}` : ''}`, { id },
    title || right ? el('header.card-head', title ? el('h3.card-title', title) : el('span'), right) : null,
    ...body);
}

function legendItem(color, label, value, tip) {
  const node = el('span.legend-item', el('i.swatch', { style: { background: color } }), el('span.legend-label', label), el('strong.num', value));
  if (tip) attachTip(node, tip);
  return node;
}

// ------------------------------------------------------------------ hero

function heroAlert(data) {
  const ctx = data.context || {};
  if (ctx.switchPending && ctx.overCapacity) {
    return el('div.banner.banner-crit', fmt('alertSwitchOver', {
      model: displayModel(data.model?.name), used: formatTokens(ctx.usedTokens), cap: formatTokens(ctx.totalTokens),
    }));
  }
  if (ctx.switchPending) return el('div.banner', t('alertSwitch'));
  if (ctx.justCompacted) return el('div.banner', t('alertCompacted'));
  if (ctx.lastStepCacheBust) {
    return el('div.banner.banner-warn', `⚡ ${t('bust')[ctx.lastStepCacheBust] || ctx.lastStepCacheBust}`);
  }
  return null;
}

function forecastText(data) {
  const f = data.forecast || {};
  const ctx = data.context || {};
  if (ctx.switchPending || ctx.justCompacted || data.conversationKind === 'agent') return null;
  const capN = (n) => (n > 99 ? '99+' : String(n));
  const { stepsRemaining: steps, turnsRemaining: turns } = f;
  if (steps === null && turns === null) return null;
  let text;
  if (turns !== null && turns >= 1) {
    text = steps !== null
      ? fmt('forecastTurns', { turns: capN(turns), steps: capN(steps) })
      : fmt('forecastTurnsOnly', { turns: capN(turns) });
  } else if (turns === 0) {
    text = fmt('forecastNextTurn', { growth: formatTokens(f.avgGrowthPerTurn || 0) });
  } else {
    text = fmt('forecastSteps', { steps: capN(steps) });
  }
  const node = el('div.forecast', el('span.forecast-icon', '⏳'), text);
  attachTip(node, fmt('forecastTip', {
    step: formatTokens(f.avgGrowthPerStep || 0), turn: formatTokens(f.avgGrowthPerTurn || 0), ns: f.sampleSteps || 0, nt: f.sampleTurns || 0,
  }));
  return node;
}

function renderHandoffButton(data, ctx) {
  if (!data.conversationId || data.conversationKind === 'agent') return null;
  const pct = data.context?.usedPercent || 0;
  const urgent = ['elevated', 'high', 'overflow'].includes(data.context?.pressure);
  const icon = svg('svg', {
    viewBox: '0 0 16 16',
    width: 12,
    height: 12,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  },
  svg('path', { d: 'M9.5 2.5H4a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 4 13.5h8a1.5 1.5 0 0 0 1.5-1.5V9' }),
  svg('path', { d: 'M8.5 7.5 14 2m0 0h-3.5M14 2v3.5' }));
  const btn = el(`button.handoff-btn${urgent ? '.urgent' : ''}`, {
    type: 'button',
    onclick: () => ctx.actions.openHandoff(),
  }, icon, t('handoffBtn'));
  attachTip(btn, urgent ? fmt('handoffUrgent', { pct: Math.round(pct) }) : t('handoffDesc'));
  return btn;
}

function renderHero(data, width, viewCtx) {
  const model = data.model || {};
  const ctx = data.context || {};
  const cap = Math.max(1, ctx.totalTokens || 1);
  const rawPct = (ctx.usedTokens || 0) / cap * 100;
  const pressure = ctx.pressure || 'healthy';
  const ringSize = width < 360 ? 96 : 116;

  const modelName = !model.detected && data.conversationKind === 'agent'
    ? t('agentModel')
    : `${displayModel(model.name)}${model.inferredFromRecent ? t('inferredSuffix') : ''}`;
  const srcKey = SOURCE_KEYS[model.capacitySource] || SOURCE_KEYS.default;
  const showSpec = Boolean(model.providerCapacityLabel && model.providerCapacityTokens !== ctx.totalTokens);

  const chips = el('div.chip-row',
    chip(`${t(srcKey)} · ${formatTokens(cap)}`, { tone: model.capacitySource === 'observed-floor' || model.capacitySource === 'observed-growth' ? 'info' : '', tip: t(`${srcKey}Tip`) }),
    showSpec ? chip(`${t('spec')} ${model.providerCapacityLabel}`, { tip: t('specTip') }) : null,
    data.workspace ? chip(data.workspace, { icon: '📁' }) : null,
    data.conversationKind === 'agent' ? chip(t('subagent'), { tone: 'muted' }) : null,
  );

  const sessionTitle = data.conversationKind === 'agent'
    ? (data.rootTitle ? `${t('agentPrefix')} · ${data.rootTitle}` : null)
    : (data.title || null);

  const pressureLabel = t('pressure')[pressure] || pressure;
  const main = el('div.hero-main',
    el('div.hero-ring', ring({
      percent: rawPct,
      pressure,
      size: ringSize,
      center: `${Math.min(999, rawPct).toFixed(rawPct >= 100 ? 0 : 1)}%`,
      sub: pressureLabel,
    })),
    el('div.hero-info',
      sessionTitle ? el('div.hero-title', { title: sessionTitle }, sessionTitle) : null,
      el('div.model-name', { title: model.inferredFromRecent ? t('inferredTip') : '' }, modelName),
      chips,
      el('div.hero-figures',
        el('div.fig', el('span.fig-label', t('used')), el('span.fig-value.num', formatTokens(ctx.usedTokens || 0))),
        el('div.fig', el('span.fig-label', t('remaining')), el('span.fig-value.num', formatTokens(ctx.remainingTokens || 0))),
        el('div.fig', el('span.fig-label', t('stepCache')), el('span.fig-value.num', formatPercent(ctx.cacheHitRate))),
      ),
    ),
  );

  const parts = [
    { key: 'cached', value: ctx.cachedTokens || 0, color: 'var(--c-cached)', tip: `${t('cached')}: ${formatTokens(ctx.cachedTokens || 0)}\n${t('cachedTip')}` },
    { key: 'fresh', value: ctx.uncachedTokens || 0, color: 'var(--c-fresh)', tip: `${t('fresh')}: ${formatTokens(ctx.uncachedTokens || 0)}\n${t('freshTip')}` },
    { key: 'out', value: ctx.outputTokensLastStep || 0, color: 'var(--c-output)', tip: `${t('stepOut')}: ${formatTokens(ctx.outputTokensLastStep || 0)}\n${t('stepOutTip')}` },
  ];

  return card(null, { cls: `hero pressure-${pressure}` },
    main,
    el('div.hero-bar',
      segBar(parts, cap, { height: 8, marker: 80 }),
      el('div.hero-bar-foot',
        el('div.legend',
          ...parts.map((p) => legendItem(p.color, t(p.key === 'cached' ? 'cached' : p.key === 'fresh' ? 'fresh' : 'stepOut'), formatTokens(p.value), p.tip)),
        ),
        renderHandoffButton(data, viewCtx),
      ),
    ),
    forecastText(data),
    heroAlert(data),
  );
}

// ------------------------------------------------------------------ tiles

function sparkline(values, { width = 120, height = 28 } = {}) {
  const root = svg('svg', { width, height, class: 'sparkline' });
  if (values.length < 2) return root;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = Math.max(1, max - min);
  const pts = values.map((v, i) => [(i / (values.length - 1)) * (width - 4) + 2, height - 3 - ((v - min) / span) * (height - 6)]);
  root.appendChild(svg('path', { d: pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '), class: 'spark-line' }));
  const [lx, ly] = pts[pts.length - 1];
  root.appendChild(svg('circle', { cx: lx, cy: ly, r: 2.5, class: 'spark-dot' }));
  return root;
}

function tile(label, value, unit, sub, extra = null, tip = null) {
  const node = el('div.tile',
    el('div.tile-label', label),
    el('div.tile-value', el('span.num', value), unit ? el('span.unit', unit) : null),
    sub ? el('div.tile-sub', sub) : null,
    extra,
  );
  if (tip) attachTip(node, tip);
  return node;
}

function renderTiles(data) {
  const tps = data.tps || {};
  const totals = data.sessionTotals || {};
  const cost = totals.cost || {};
  const comp = data.compaction || {};
  const cache = data.cache || {};
  const fmtTps = (v) => (v !== null && v !== undefined ? v.toFixed(1) : '--');
  const series = (tps.series || []).map((s) => s.tps);

  const speed = tile(
    t('speed'), fmtTps(tps.recentTps), 'tok/s',
    fmt('speedSub', { latest: fmtTps(tps.latestTps), avg: fmtTps(tps.sessionTps) }),
    sparkline(series),
    fmt('speedTip', { n: tps.measuredStepCount || 0, total: totals.plannerSteps || 0 }),
  );

  const cacheTile = tile(
    t('promptCache'), formatPercent(data.context?.cacheHitRate, 1), null,
    fmt('cacheSub', { session: formatPercent(cache.sessionHitRate ?? totals.cacheHitRate, 1) }),
    el('div.ttl', { id: 'ttl-chip' }),
    t('cacheTip'),
  );

  const fresh = (totals.uncachedInputTokens || 0) + (totals.outputTokens || 0);
  const saved = Number(cost.cacheSavedUsd) || 0;
  const usage = tile(
    t('sessionUsage'), formatTokens(fresh), t('freshUnit'),
    `≈ ${formatUsd(cost.estimatedCostUsd)}${saved >= 0.01 ? ` · ${fmt('savedShort', { usd: formatUsd(saved) })}` : ''}`,
    el('div.tile-foot', fmt('callsCount', { n: totals.plannerSteps || 0 }),
      data.insights?.thinking?.totalTokens > 0 ? ` · ${fmt('thinkingFoot', { pct: Math.round(data.insights.thinking.outputShare || 0) })}` : ''),
    fmt('usageTip', {
      out: formatTokens(totals.outputTokens || 0), cache: formatTokens(totals.cacheReadTokens || 0),
      full: formatUsd(cost.fullCostWithoutCacheUsd), pct: cost.cacheSavedPercent || 0,
    }),
  );

  const sub = data.subagents || {};
  const compTile = tile(
    t('compactions'), String(comp.count || 0), null,
    comp.count
      ? fmt('compSub', { auto: comp.autoCount || 0, manual: comp.manualCount || 0 })
      : t('noCompaction'),
    sub.count > 0 ? el('div.tile-foot', fmt('subagentFoot', { n: sub.count, tokens: formatTokens(sub.freshTokens || 0) })) : (comp.lastAutoTriggerTokens ? el('div.tile-foot', fmt('lastAutoAt', { tokens: formatTokens(comp.lastAutoTriggerTokens) })) : null),
  );

  return el('div.tiles', speed, cacheTile, usage, compTile);
}

/** Live prompt-cache TTL chip (updated every second without a full re-render). */
export function tickOverview(state) {
  const node = document.getElementById('ttl-chip');
  const cache = state.metrics?.cache;
  if (!node) return;
  if (!cache?.lastCallAtMs) {
    node.textContent = '';
    node.className = 'ttl';
    return;
  }
  const idle = Date.now() - cache.lastCallAtMs;
  const left = (cache.ttlMs || 300000) - idle;
  let cls = 'ttl ttl-warm';
  let text;
  if (left <= 0) {
    cls = 'ttl ttl-cold';
    text = fmt('ttlCold', { idle: formatRelative(cache.lastCallAtMs) });
  } else if (left <= 60_000) {
    cls = 'ttl ttl-expiring';
    text = fmt('ttlExpiring', { left: formatClock(left) });
  } else {
    text = fmt('ttlWarm', { left: formatClock(left) });
  }
  node.className = cls;
  node.textContent = text;
}

// ------------------------------------------------------------------ composition

function renderComposition(data, ctx) {
  const comp = data.composition;
  if (!comp || !comp.items?.length) return null;
  const view = ctx.state.view.overview.compView;
  const labels = t('cat');
  const items = comp.items
    .filter((it) => it.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .map((it) => ({
      ...it,
      color: CATEGORY_COLORS[it.key] || 'var(--muted-fg)',
      label: labels[it.key] || it.key,
      tip: `${labels[it.key] || it.key}: ${formatTokens(it.tokens)} (${it.percent}%)\n${t('catTip')[it.key] || ''}`,
    }));

  const toggle = el('div.seg-control.seg-sm',
    ...['bar', 'grid'].map((v) => el(`button.seg-btn${view === v ? '.active' : ''}`, {
      type: 'button', onclick: () => ctx.actions.setView('overview', { compView: v }),
    }, t(v === 'bar' ? 'viewBar' : 'viewGrid'))));

  const visual = view === 'grid'
    ? waffle(items.map((it) => ({ key: it.key, value: it.tokens, color: it.color, tip: it.tip })))
    : segBar(items.map((it) => ({ key: it.key, value: it.tokens, color: it.color, tip: it.tip })), comp.totalTokens, { height: 14 });

  const max = Math.max(...items.map((it) => it.tokens), 1);
  const list = el('div.rank-list',
    ...items.map((it) => {
      const row = el('div.rank-row',
        el('i.swatch', { style: { background: it.color } }),
        el('span.rank-name', it.label),
        el('span.rank-bar', el('span.rank-fill', { style: { width: `${(it.tokens / max) * 100}%`, background: it.color } })),
        el('span.rank-val.num', formatTokens(it.tokens)),
        el('span.rank-pct.num', `${it.percent.toFixed(1)}%`),
      );
      attachTip(row, it.tip);
      return row;
    }),
  );

  const residual = renderResidual(comp, data.contextSources);
  return card(t('composition'), {
    right: el('div.head-actions', chip(t('estimated'), { tone: 'muted', tip: t('estimatedTip') }), toggle),
  },
  el('div.comp-visual', visual),
  list,
  residual,
  el('p.hint', comp.overEstimated ? t('compOverNote') : (residual ? t('compSplitNote') : t('compNote'))));
}

const RESIDUAL_COLORS = {
  rules: 'var(--p3)',
  skills: 'var(--p4)',
  mcp: 'var(--p6)',
  systemPrompt: 'var(--c-residual)',
};

/** Rules / skill index / MCP / system prompt split of the `systemAndTools` residual. */
function renderResidual(comp, sources) {
  const parts = comp.residual?.parts?.filter((p) => p.tokens > 0);
  if (!parts?.length || !sources) return null;
  const labels = t('res');
  const tips = t('resTip');
  const total = parts.reduce((a, p) => a + p.tokens, 0) || 1;
  const tipFor = (key) => {
    if (key === 'rules') return tips.rules.replace('{n}', String(sources.rules?.filter((r) => r.tokens > 0).length || 0));
    if (key === 'skills') return tips.skills.replace('{n}', String(sources.skills?.count || 0));
    if (key === 'mcp') {
      return tips.mcp.replace('{servers}', String(sources.mcp?.servers?.length || 0))
        .replace('{tools}', String(sources.mcp?.tools || 0))
        .replace('{schema}', formatTokens(sources.mcp?.schemaTokens || 0));
    }
    return tips.systemPrompt;
  };
  return el('div.residual',
    el('div.residual-bar', ...parts.map((p) => {
      const seg = el('span.residual-seg', { style: { width: `${(p.tokens / total) * 100}%`, background: RESIDUAL_COLORS[p.key] } });
      attachTip(seg, `${labels[p.key]}: ${formatTokens(p.tokens)}\n${tipFor(p.key)}`);
      return seg;
    })),
    el('div.residual-list', ...parts.map((p) => {
      const row = el('div.residual-row',
        el('span.residual-branch', '↳'),
        el('i.swatch', { style: { background: RESIDUAL_COLORS[p.key] } }),
        el('span.residual-name', labels[p.key] || p.key),
        el('span.rank-val.num', formatTokens(p.tokens)),
      );
      attachTip(row, `${labels[p.key]}: ${formatTokens(p.tokens)} (${((p.tokens / (comp.totalTokens || 1)) * 100).toFixed(1)}%)\n${tipFor(p.key)}`);
      return row;
    })),
  );
}

// ------------------------------------------------------------------ this turn

/** Summary of the latest user turn from the per-call rows. */
export function summarizeTurn(steps, checkpoints = []) {
  if (!steps?.length) return null;
  const turnIndex = steps[steps.length - 1].turnIndex;
  const rows = steps.filter((s) => s.turnIndex === turnIndex);
  if (!rows.length) return null;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const prev = [...steps].reverse().find((s) => s.turnIndex < turnIndex && s.contextTokens > 0);
  const compacted = checkpoints.some((c) => c.stepIndex > (prev?.stepIndex ?? first.stepIndex - 1) && c.stepIndex < last.stepIndex);
  const base = prev?.contextTokens ?? first.promptTokens ?? 0;
  const sum = (key) => rows.reduce((a, s) => a + (s[key] || 0), 0);
  const endMs = last.createdAtMs ? last.createdAtMs + Math.round((last.elapsedSec || 0) * 1000) : 0;
  const output = sum('outputTokens');
  const thinking = sum('thinkingTokens');
  return {
    turnIndex,
    calls: rows.length,
    tools: sum('toolCount'),
    errors: sum('toolErrors'),
    busts: rows.filter((s) => s.cacheBust).length,
    growth: compacted ? null : (last.contextTokens || 0) - base,
    compacted,
    output,
    thinking,
    thinkingPct: output > 0 ? Math.min(100, Math.round((thinking / output) * 100)) : 0,
    cost: sum('estimatedCostUsd'),
    elapsedSec: first.createdAtMs && endMs > first.createdAtMs ? (endMs - first.createdAtMs) / 1000 : null,
  };
}

function renderTurn(data) {
  const turn = summarizeTurn(data.steps, data.checkpoints);
  if (!turn || data.context?.justCompacted) return null;
  const running = data.sessionTotals?.activeStepStatus && /RUNNING|PENDING|GENERATING/i.test(data.sessionTotals.activeStepStatus);
  const stat = (label, value, cls = '') => el(`div.turn-stat${cls}`, el('span.turn-label', label), el('span.turn-value.num', value));
  const node = el('section.card.turn-card',
    el('div.turn-head',
      el('span.turn-title', `${t('turnTitle')} · ${fmt('turnN', { n: turn.turnIndex })}`),
      running ? el('span.turn-live', t('turnRunning')) : null,
      turn.errors ? el('span.chip.chip-crit', `⚠ ${turn.errors}`) : null,
      turn.busts ? el('span.chip.chip-warn', `⚡ ${turn.busts}`) : null),
    el('div.turn-stats',
      stat(t('turnCalls'), String(turn.calls)),
      stat(t('turnTools'), String(turn.tools)),
      stat(t('turnGrowth'), turn.compacted ? '↺' : `${turn.growth >= 0 ? '+' : ''}${formatTokens(turn.growth)}`, turn.growth > 30_000 ? '.turn-hot' : ''),
      stat(t('turnOut'), formatTokens(turn.output)),
      stat(t('turnTime'), turn.elapsedSec !== null ? formatDuration(turn.elapsedSec) : '--'),
      stat(t('turnCost'), formatUsd(turn.cost)),
    ),
    turn.thinking > 0
      ? el('div.turn-think', el('span.turn-think-bar', el('span', { style: { width: `${turn.thinkingPct}%` } })), el('span.muted.small', fmt('turnThinking', { pct: turn.thinkingPct })))
      : null,
  );
  attachTip(node, `${fmt('turnTip', {
    n: turn.turnIndex, calls: turn.calls, tools: turn.tools, errors: turn.errors, busts: turn.busts,
    thinking: formatTokens(turn.thinking), pct: turn.thinkingPct,
  })}${turn.compacted ? `\n${t('turnCompacted')}` : ''}\n${t('thinkingTip')}`);
  return node;
}

// ------------------------------------------------------------------ context hogs

const HOG_ICONS = { toolResult: '🔧', user: '👤', assistant: '✦', system: '⚙' };

function renderHogs(data, ctx) {
  const hogs = data.insights?.hogs || [];
  if (!hogs.length) return null;
  const kinds = t('hogKinds');
  const max = Math.max(...hogs.map((h) => h.tokens), 1);
  const rows = hogs.map((h) => {
    const name = h.kind === 'toolResult' ? `${h.tool}${h.label ? ` · ${h.label}` : ''}` : kinds[h.kind] || h.kind;
    const row = el('button.hog-row', {
      type: 'button',
      disabled: h.callStepIndex === null || h.callStepIndex === undefined,
      onclick: () => (h.callStepIndex !== null && h.callStepIndex !== undefined ? ctx.actions.goToStep(h.callStepIndex) : null),
    },
    el('span.hog-icon', HOG_ICONS[h.kind] || '•'),
    el('span.hog-name', el('span.hog-title', name), el('span.hog-step.mono', `#${h.stepIndex ?? '-'}`)),
    el('span.rank-bar', el('span.rank-fill', { style: { width: `${(h.tokens / max) * 100}%`, background: h.error ? 'var(--crit)' : 'var(--c-toolresult)' } })),
    el('span.rank-val.num', formatTokens(h.tokens)),
    el('span.rank-pct.num', `${h.percent.toFixed(1)}%`));
    attachTip(row, fmt('hogTip', { step: h.stepIndex ?? '-', kind: kinds[h.kind] || h.kind, tokens: formatTokens(h.tokens), pct: h.percent }));
    return row;
  });
  return card(t('hogsTitle'), { right: el('span.muted.small', fmt('hogsSub', { n: hogs.length })) },
    el('div.hog-list', rows),
    el('p.hint', t('hogsHint')));
}

// ------------------------------------------------------------------ subagents

function renderSubagents(data, ctx) {
  const members = data.subagents?.members || [];
  if (!members.length) return null;
  const totalCost = members.reduce((a, m) => a + (m.estimatedCostUsd || 0), 0) || 1;
  const rows = members.map((m) => {
    const share = ((m.estimatedCostUsd || 0) / totalCost) * 100;
    const row = el('div.member',
      el('div.member-main',
        el('div.member-title',
          el('span.member-model', shortModel(m.model)),
          el('span.member-id.mono', m.conversationId.slice(0, 8)),
        ),
        el('div.member-meta',
          `${fmt('callsCount', { n: m.stepCount || 0 })} · ${formatTokens(m.freshTokens || 0)} · ${formatUsd(m.estimatedCostUsd)} · ${formatRelative(m.updatedAtMs)}`),
        el('div.member-bar', el('span', { style: { width: `${Math.max(2, share)}%` } })),
      ),
      el('div.member-actions',
        el('button.mini-btn', { type: 'button', onclick: () => ctx.actions.selectConversation(m.conversationId) }, t('inspect')),
        ctx.actions.canOpenConversation()
          ? el('button.mini-btn', { type: 'button', title: t('openConv'), onclick: () => ctx.actions.openConversation(m.conversationId) }, '↗')
          : null,
      ),
    );
    attachTip(row, fmt('memberTip', { pct: share.toFixed(0), ctx: formatTokens(m.contextUsedTokens || 0), cp: m.contextPercent ?? 0 }));
    return row;
  });
  const sub = data.subagents || {};
  return card(fmt('subagentsTitle', { n: members.length }), {
    right: el('span.muted.small', `+${formatTokens(sub.freshTokens || 0)} · ${formatUsd(sub.estimatedCostUsd)}`),
  }, el('div.member-list', rows));
}

// ------------------------------------------------------------------ speed trend

function renderTrend(data, width) {
  const series = data.tps?.series || [];
  const sources = t('timingSources');
  const chartBox = el('div.chart-box');
  if (!series.length) {
    chartBox.appendChild(el('div.empty.empty-sm', t('noSpeedData')));
  } else {
    chartBox.appendChild(lineChart(series.map((s) => ({
      value: s.tps,
      label: `#${s.stepIndex}`,
      tip: `#${s.stepIndex} · ${s.tps} tok/s\n${s.outputTokens} tok / ${s.elapsedSec}s · ${sources[s.timingSource] || s.timingSource}`,
    })), { width: Math.max(200, width - 30), height: 120, fmt: (v) => v.toFixed(0) }));
  }
  const vals = series.map((s) => s.tps);
  return card(t('speedTrend'), {
    right: vals.length ? el('span.muted.small.num', `${Math.min(...vals).toFixed(0)}–${Math.max(...vals).toFixed(0)} tok/s`) : null,
  }, chartBox, el('p.hint', data.hooksActive ? t('noteHooksActive') : t('noteHooksInactive')));
}

// ------------------------------------------------------------------ entry

export function renderOverview(container, data, ctx) {
  if (!data) {
    mount(container, el('div.skeleton-stack', el('div.skeleton.sk-hero'), el('div.skeleton.sk-row'), el('div.skeleton.sk-card')));
    return;
  }
  if (!data.exists && !data.conversationId) {
    mount(container, emptyState());
    return;
  }
  const width = ctx.width;
  // `.overview-grid` switches to 1.35fr / 1fr at 860px; size the trend SVG to `.col-main`.
  const mainColW = width >= 860 ? Math.floor((width - 12) * (1.35 / 2.35)) : width;
  mount(container,
    el('div.overview-grid',
      el('div.col-main', renderHero(data, width, ctx), renderTurn(data), renderTiles(data), renderTrend(data, mainColW)),
      el('div.col-side', renderComposition(data, ctx), renderHogs(data, ctx), renderSubagents(data, ctx)),
    ));
  tickOverview(ctx.state);
}
