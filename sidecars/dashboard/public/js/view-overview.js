// Overview tab: dual-mode renderer supporting Paper Gauge (borderless warm paper dial)
// and Classic v1.7.1 (Material Design 2 donut ring + 4-column scorecard).
import { t, fmt } from './i18n.js';
import {
  CATEGORY_COLORS, displayModel, el, formatCapacity, formatClock, formatDuration, formatPercent, formatRelative, formatTokens, formatUsd, mount, shortModel, toolFailureCount,
} from './format.js';
import { attachTip, capacityDial, lineChart, mdIcon, ring, segBar, sparkChart, strokeIcon, waffle } from './charts.js';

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

function card(title, { right = null, cls = '', id = null, tip = null } = {}, ...body) {
  let heading = null;
  if (title) {
    heading = el(`h3.card-title${tip ? '.has-tip' : ''}`, title);
    if (tip) attachTip(heading, tip);
  }
  return el(`section.card${cls ? `.${cls}` : ''}`, { id },
    heading || right ? el('header.card-head', heading || el('span'), right) : null,
    ...body);
}

function legendItem(color, label, value, tip) {
  const node = el('span.legend-item', el('i.swatch', { style: { background: color } }), el('span.legend-label', label), el('strong.num', value));
  if (tip) attachTip(node, tip);
  return node;
}

// ------------------------------------------------------------------ shared helpers

function heroAlert(data, { showCompacted = true } = {}) {
  const ctx = data.context || {};
  if (ctx.switchPending && ctx.overCapacity) {
    return el('div.banner.banner-crit', fmt('alertSwitchOver', {
      model: displayModel(data.model?.name), used: formatTokens(ctx.usedTokens), cap: formatTokens(ctx.totalTokens),
    }));
  }
  if (ctx.switchPending) return el('div.banner', t('alertSwitch'));
  if (ctx.justCompacted) return showCompacted ? el('div.banner', t('alertCompacted')) : null;
  if (ctx.lastStepCacheBust) {
    return el('div.banner.banner-warn', mdIcon('bolt', 15), t('bust')[ctx.lastStepCacheBust] || ctx.lastStepCacheBust);
  }
  return null;
}

function forecastTip(data) {
  const f = data.forecast || {};
  const ctx = data.context || {};
  if (ctx.switchPending || ctx.justCompacted || data.conversationKind === 'agent') return null;
  const capN = (n) => (n > 99 ? '99+' : String(n));
  const { stepsRemaining: steps = null, turnsRemaining: turns = null } = f;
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
  const pace = fmt('forecastTip', {
    step: formatTokens(f.avgGrowthPerStep || 0), turn: formatTokens(f.avgGrowthPerTurn || 0), ns: f.sampleSteps || 0, nt: f.sampleTurns || 0,
  });
  return `${text}\n${pace}`;
}

function formatTtlLine(cache) {
  if (!cache?.lastCallAtMs) return '';
  const idle = Date.now() - cache.lastCallAtMs;
  const left = (cache.ttlMs || 300000) - idle;
  if (left <= 0) return fmt('ttlCold', { idle: formatRelative(cache.lastCallAtMs) });
  if (left <= 60_000) return fmt('ttlExpiring', { left: formatClock(left) });
  return fmt('ttlWarm', { left: formatClock(left) });
}

export function capacityForecast(data) {
  const ctx = data.context || {};
  if (ctx.switchPending || ctx.justCompacted || data.conversationKind === 'agent') return null;
  const { turnsRemaining, stepsRemaining } = data.forecast || {};
  const byTurn = Number.isFinite(turnsRemaining);
  const count = byTurn ? turnsRemaining : stepsRemaining;
  if (!Number.isFinite(count)) return null;
  if (count <= 0) return { text: t(byTurn ? 'nextTurn' : 'nextCall') };
  return { text: count > 99 ? '99+' : String(count), unit: t(byTurn ? 'turnsLeft' : 'callsLeft') };
}

// Count failed tool results, not just affected rows. Use the same rows as the Calls filter.
export function callFailures(steps = []) {
  let total = 0;
  let current = 0;
  let tools = 0;
  const lastTurn = steps.at(-1)?.turnIndex;
  for (const step of steps) {
    if (!(step.toolErrors > 0)) continue;
    total += step.toolErrors;
    if (lastTurn != null && step.turnIndex === lastTurn) current += step.toolErrors;
    tools += toolFailureCount(step);
  }
  return { total, current, tools };
}

/** Live prompt-cache TTL hook (TTL updates dynamically inside tooltips). */
export function tickOverview() {}

// ------------------------------------------------------------------ shared diagnostic blocks

function renderWindowDetails(data) {
  const ctx = data.context || {};
  const model = data.model || {};
  const cap = ctx.totalTokens || 0;
  const srcKey = SOURCE_KEYS[model.capacitySource] || SOURCE_KEYS.default;
  const source = el('span.has-tip', `${t(srcKey)} ${formatCapacity(cap)}`);
  attachTip(source, `${t(`${srcKey}Tip`)}\n(${cap.toLocaleString('en-US')} tokens)`);
  const spec = model.providerCapacityLabel && model.providerCapacityTokens !== cap
    ? el('span.has-tip', `${t('spec')} ${model.providerCapacityLabel}`) : null;
  if (spec) attachTip(spec, t('specTip'));
  const parts = [
    { key: 'cached', value: ctx.cachedTokens || 0, color: 'var(--c-cached)' },
    { key: 'fresh', value: ctx.uncachedTokens || 0, color: 'var(--c-fresh)' },
    { key: 'stepOut', value: ctx.outputTokensLastStep || 0, color: 'var(--c-output)' },
  ].map((p) => ({ ...p, tip: `${t(p.key)}: ${formatTokens(p.value)}\n${t(`${p.key}Tip`)}` }));
  const comp = data.compaction || {};
  const sub = data.subagents || {};
  const info = [
    comp.count ? fmt('compSub', { auto: comp.autoCount || 0, manual: comp.manualCount || 0 }) : t('noCompaction'),
    comp.lastAutoTriggerTokens ? fmt('lastAutoAt', { tokens: formatTokens(comp.lastAutoTriggerTokens) }) : '',
    sub.count > 0 ? fmt('subagentFoot', { n: sub.count, tokens: formatTokens(sub.freshTokens || 0) }) : '',
  ].filter(Boolean).join(' · ');
  return card(t('windowDetails'), { right: el('span.muted.small', `${t('compactions')} · ${comp.count || 0}`) },
    el('div.window-meta', source, spec), segBar(parts, cap, { height: 6, marker: 80 }),
    el('div.legend', parts.map((p) => legendItem(p.color, t(p.key), formatTokens(p.value), p.tip))),
    el('p.hint', info));
}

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
    : segBar(items.map((it) => ({ key: it.key, value: it.tokens, color: it.color, tip: it.tip })), comp.totalTokens, { height: 9 });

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
    right: toggle,
    tip: `${t('estimatedTip')}\n${comp.overEstimated ? t('compOverNote') : (residual ? t('compSplitNote') : t('compNote'))}`,
  },
  el('div.comp-visual', visual),
  list,
  residual);
}

const RESIDUAL_COLORS = {
  rules: 'var(--p3)',
  skills: 'var(--p4)',
  mcp: 'var(--p6)',
  systemPrompt: 'var(--c-residual)',
};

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
      turn.errors ? el('span.chip.chip-crit', mdIcon('error', 13), fmt('failedBadge', { n: turn.errors })) : null,
      turn.busts ? el('span.chip.chip-warn', mdIcon('bolt', 13), String(turn.busts)) : null),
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

const HOG_ICONS = { toolResult: 'build', user: 'person', assistant: 'spark', system: 'tune' };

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
    el('span.hog-icon', mdIcon(HOG_ICONS[h.kind] || 'tune', 14)),
    el('span.hog-name', el('span.hog-title', name), el('span.hog-step.mono', `#${h.stepIndex ?? '-'}`)),
    el('span.rank-bar', el('span.rank-fill', { style: { width: `${(h.tokens / max) * 100}%`, background: h.error ? 'var(--crit)' : 'var(--c-toolresult)' } })),
    el('span.rank-val.num', formatTokens(h.tokens)),
    el('span.rank-pct.num', `${h.percent.toFixed(1)}%`));
    attachTip(row, fmt('hogTip', { step: h.stepIndex ?? '-', kind: kinds[h.kind] || h.kind, tokens: formatTokens(h.tokens), pct: h.percent }));
    return row;
  });
  return card(t('hogsTitle'), {
    right: el('span.muted.small', fmt('hogsSub', { n: hogs.length })),
    tip: t('hogsHint'),
  }, el('div.hog-list', rows));
}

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
          ? el('button.mini-btn', { type: 'button', title: t('openConv'), onclick: () => ctx.actions.openConversation(m.conversationId) }, mdIcon('open', 13))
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

// ------------------------------------------------------------------ Classic v1.7.1 overview

function renderClassicHandoffButton(data, ctx) {
  if (!data.conversationId || data.conversationKind === 'agent') return null;
  const pct = data.context?.usedPercent || 0;
  const urgent = ['elevated', 'high', 'overflow'].includes(data.context?.pressure);
  const btn = el('button.handoff-btn', {
    type: 'button',
    onclick: () => ctx.actions.openHandoff(),
  }, mdIcon('open', 14), t('handoffBtn'));
  attachTip(btn, urgent ? fmt('handoffUrgent', { pct: Math.round(pct) }) : t('handoffDesc'));
  return btn;
}

function metaItem(text, tip = null) {
  const node = el(`span.hero-meta-item${tip ? '.has-tip' : ''}`, text);
  if (tip) attachTip(node, tip);
  return node;
}

function renderClassicHero(data, width, viewCtx) {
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

  const metaParts = [
    metaItem(`${t(srcKey)} ${formatCapacity(cap)}`, `${t(`${srcKey}Tip`)}\n(${cap.toLocaleString('en-US')} tokens)`),
  ];
  if (showSpec) metaParts.push(metaItem(`${t('spec')} ${model.providerCapacityLabel}`, t('specTip')));
  if (data.conversationKind === 'agent') metaParts.push(metaItem(t('subagent')));
  const metaNodes = [];
  metaParts.forEach((part, idx) => {
    if (idx > 0) metaNodes.push(el('span.hero-meta-sep', '·'));
    metaNodes.push(part);
  });
  const metaRow = el('div.hero-meta', ...metaNodes);

  const sessionTitle = data.conversationKind === 'agent'
    ? (data.rootTitle ? `${t('agentPrefix')} · ${data.rootTitle}` : null)
    : (data.title || null);
  let titleNode = null;
  if (sessionTitle) {
    const titleTip = data.workspace
      ? `${sessionTitle}\n${fmt('workspaceTip', { ws: data.workspace })}`
      : sessionTitle;
    titleNode = el('div.hero-title.has-tip', sessionTitle);
    attachTip(titleNode, titleTip);
  }
  const modelNode = el(`div.model-name${model.inferredFromRecent || (!sessionTitle && data.workspace) ? '.has-tip' : ''}`, modelName);
  const modelTip = [
    model.inferredFromRecent ? t('inferredTip') : '',
    !sessionTitle && data.workspace ? fmt('workspaceTip', { ws: data.workspace }) : '',
  ].filter(Boolean).join('\n');
  if (modelTip) attachTip(modelNode, modelTip);

  const pressureLabel = t('pressure')[pressure] || pressure;
  const ringWrap = el('div.hero-ring', ring({
    percent: rawPct,
    pressure,
    size: ringSize,
    center: `${Math.min(999, rawPct).toFixed(rawPct >= 100 ? 0 : 1)}%`,
    sub: pressureLabel,
  }));
  const ringTip = forecastTip(data) || `${formatTokens(ctx.usedTokens || 0)} / ${formatCapacity(cap)} (${rawPct.toFixed(1)}%)`;
  attachTip(ringWrap, ringTip);
  const main = el('div.hero-main',
    ringWrap,
    el('div.hero-info',
      titleNode,
      modelNode,
      metaRow,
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

  return card(null, { cls: `hero-classic pressure-${pressure}` },
    main,
    el('div.hero-bar',
      segBar(parts, cap, { height: 6, marker: 80 }),
      el('div.hero-bar-foot',
        el('div.legend',
          ...parts.map((p) => legendItem(p.color, t(p.key === 'cached' ? 'cached' : p.key === 'fresh' ? 'fresh' : 'stepOut'), formatTokens(p.value), p.tip)),
        ),
        renderClassicHandoffButton(data, viewCtx),
      ),
    ),
    heroAlert(data),
  );
}

function classicTile(label, value, unit, sub, extra = null, tip = null) {
  const node = el('div.tile',
    el('div.tile-label', label),
    el('div.tile-value', el('span.num', value), unit ? el('span.unit', unit) : null),
    sub ? el('div.tile-sub', sub) : null,
    extra,
  );
  if (tip) attachTip(node, tip);
  return node;
}

function renderClassicTiles(data) {
  const tps = data.tps || {};
  const totals = data.sessionTotals || {};
  const cost = totals.cost || {};
  const comp = data.compaction || {};
  const cache = data.cache || {};
  const fmtTps = (v) => (v !== null && v !== undefined ? v.toFixed(1) : '--');

  const speed = classicTile(
    t('speed'), fmtTps(tps.recentTps), 'tok/s',
    fmt('speedSub', { latest: fmtTps(tps.latestTps), avg: fmtTps(tps.sessionTps) }),
    null,
    fmt('speedTip', { n: tps.measuredStepCount || 0, total: totals.plannerSteps || 0 }),
  );

  const cacheTile = classicTile(
    t('promptCache'), formatPercent(data.context?.cacheHitRate, 1), null,
    fmt('cacheSub', { session: formatPercent(cache.sessionHitRate ?? totals.cacheHitRate, 1) }),
    null,
    () => [formatTtlLine(cache), t('cacheTip')].filter(Boolean).join('\n'),
  );

  const fresh = (totals.uncachedInputTokens || 0) + (totals.outputTokens || 0);
  const saved = Number(cost.cacheSavedUsd) || 0;
  const thinkingLine = data.insights?.thinking?.totalTokens > 0
    ? ` · ${fmt('thinkingFoot', { pct: Math.round(data.insights.thinking.outputShare || 0) })}`
    : '';
  const usage = classicTile(
    t('sessionUsage'), formatTokens(fresh), null,
    `≈ ${formatUsd(cost.estimatedCostUsd)}${saved >= 0.01 ? ` · ${fmt('savedShort', { usd: formatUsd(saved) })}` : ''}`,
    null,
    [
      `${t('freshUnit')} · ${fmt('callsCount', { n: totals.plannerSteps || 0 })}${thinkingLine}`,
      fmt('usageTip', {
        out: formatTokens(totals.outputTokens || 0), cache: formatTokens(totals.cacheReadTokens || 0),
        full: formatUsd(cost.fullCostWithoutCacheUsd), pct: cost.cacheSavedPercent || 0,
      }),
    ].join('\n'),
  );

  const sub = data.subagents || {};
  const compExtra = [
    sub.count > 0 ? fmt('subagentFoot', { n: sub.count, tokens: formatTokens(sub.freshTokens || 0) }) : '',
    comp.lastAutoTriggerTokens ? fmt('lastAutoAt', { tokens: formatTokens(comp.lastAutoTriggerTokens) }) : '',
  ].filter(Boolean).join('\n');
  const compTile = classicTile(
    t('compactions'), String(comp.count || 0), null,
    comp.count
      ? fmt('compSub', { auto: comp.autoCount || 0, manual: comp.manualCount || 0 })
      : t('noCompaction'),
    null,
    compExtra || null,
  );

  return el('div.tiles', speed, cacheTile, usage, compTile);
}

function renderClassicSpeed(data, width) {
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
    tip: data.hooksActive ? t('noteHooksActive') : t('noteHooksInactive'),
  }, chartBox);
}

function renderClassicOverview(container, data, ctx) {
  const width = ctx.width;
  const mainColW = width >= 860 ? Math.floor((width - 12) * (1.35 / 2.35)) : width;
  mount(container,
    el('div.overview-grid',
      el('div.col-main',
        renderClassicHero(data, width, ctx),
        renderTurn(data),
        renderClassicTiles(data),
        renderClassicSpeed(data, mainColW)),
      el('div.col-side',
        renderComposition(data, ctx),
        renderHogs(data, ctx),
        renderSubagents(data, ctx)),
    ));
}

// ------------------------------------------------------------------ Paper Gauge overview (initial mockup design)

function readingItem(label, value, tip) {
  const parts = String(value).match(/^(.+?)([%万亿KMB])$/);
  const node = el('div.reading',
    el('span', label),
    el('strong.num', parts ? [parts[1], el('small', parts[2])] : value));
  if (tip) attachTip(node, tip);
  return node;
}

function renderPaperReadings(data) {
  const totals = data.sessionTotals || {};
  const cost = totals.cost || {};
  const cache = data.cache || {};
  const fresh = (totals.uncachedInputTokens || 0) + (totals.outputTokens || 0);
  const usageTip = [
    t('freshUnit'), fmt('callsCount', { n: totals.plannerSteps || 0 }),
    data.insights?.thinking?.totalTokens > 0 ? fmt('thinkingFoot', { pct: Math.round(data.insights.thinking.outputShare || 0) }) : '',
  ].filter(Boolean).join(' · ');
  const costTip = fmt('usageTip', {
    out: formatTokens(totals.outputTokens || 0), cache: formatTokens(totals.cacheReadTokens || 0),
    full: formatUsd(cost.fullCostWithoutCacheUsd), pct: cost.cacheSavedPercent || 0,
  });
  return el('div.readings',
    readingItem(t('hitLabel'), formatPercent(data.context?.cacheHitRate), () => [
      fmt('cacheSub', { session: formatPercent(cache.sessionHitRate ?? totals.cacheHitRate) }),
      formatTtlLine(cache), t('cacheTip'),
    ].filter(Boolean).join('\n')),
    readingItem(t('usageLabel'), formatTokens(fresh), usageTip),
    readingItem(t('costLabel'), formatUsd(cost.estimatedCostUsd),
      cost.cacheSavedUsd >= 0.01 ? `${costTip}\n${fmt('savedShort', { usd: formatUsd(cost.cacheSavedUsd) })}` : costTip));
}

function renderPaperHero(data) {
  const ctx = data.context || {};
  const pressure = ctx.pressure || 'healthy';
  const status = t('pressure')[pressure] || pressure;
  const cap = ctx.totalTokens;
  const used = ctx.usedTokens || 0;
  const pct = cap > 0 ? used / cap * 100 : null;
  const label = pct == null ? '—' : pct > 999 ? '999+' : pct.toFixed(pct >= 100 ? 0 : 1);
  const forecast = capacityForecast(data);

  const dial = el('div.dial',
    capacityDial(pct ?? 0),
    el('div.dial-center',
      el('strong.num', label, pct == null ? null : el('small', '%')),
      el('span.dial-cap', t('capacityLabel'))));

  const details = el('div.capacity-facts',
    el('div.fact-kicker', t(forecast ? 'untilCompact' : 'fillStatus')),
    el('div.forecast', forecast?.unit ? [el('strong.num', forecast.text), el('span', forecast.unit)] : forecast?.text || status),
    el('div.gauge-meta',
      el('div.space-left', t('capacityLeft'), ' ', el('b.num', formatTokens(ctx.remainingTokens)), ' tokens'),
      el('div.num', `${t('used')} ${formatTokens(used)} / ${cap ? formatTokens(cap) : '—'}`)));

  attachTip(dial, `${status} · ${formatTokens(used)} / ${cap ? formatCapacity(cap) : '—'}`);
  if (forecast) attachTip(details, forecastTip(data));
  else if (ctx.justCompacted) attachTip(details, t('alertCompacted'));

  return el(`section.gaugepanel.pressure-${pressure}`,
    el('div.capacity', dial, details),
    renderPaperReadings(data),
    heroAlert(data, { showCompacted: false }));
}

function renderPaperFailurePill(data, ctx) {
  const { total, current, tools } = callFailures(data.steps);
  if (!total) return null;
  const tipParts = [
    tools ? fmt('toolFailureCount', { n: tools }) : null,
    total > tools ? fmt('callFailureCount', { n: total - tools }) : null,
    current ? fmt('turnFailed', { n: current }) : null,
    t('failurePillTip'),
  ].filter(Boolean);
  const pill = el('button.failure-pill', {
    type: 'button',
    onclick: () => ctx.actions.showCalls('errors'),
    'aria-label': tipParts.join(' · '),
  },
  strokeIcon('error', 12),
  el('span.num', fmt('failurePillShort', { n: total })));
  attachTip(pill, tipParts.join('\n'));
  return pill;
}

function renderPaperTrend(data, ctx) {
  const speed = ctx.state.view.overview.trend !== 'context';
  const tps = data.tps || {};
  const sources = t('timingSources');
  const points = speed
    ? (tps.series || []).map((s) => ({
      value: s.tps,
      label: `#${s.stepIndex}`,
      tip: `#${s.stepIndex} · ${s.tps} tok/s\n${s.outputTokens} tok / ${s.elapsedSec}s · ${sources[s.timingSource] || s.timingSource}`,
    }))
    : (data.steps || []).slice(-24).map((s) => ({
      value: s.contextTokens,
      label: `#${s.stepIndex}`,
      tip: `#${s.stepIndex} · ${formatTokens(s.contextTokens)} tokens`,
    })).filter((p) => Number.isFinite(p.value));

  const toggle = el('div.seg-control.seg-sm', ...['speed', 'context'].map((trend) => {
    const active = (trend === 'speed') === speed;
    return el(`button.seg-btn${active ? '.active' : ''}`, {
      id: `trend-${trend}`, type: 'button', 'aria-pressed': String(active),
      onclick: () => ctx.actions.setView('overview', { trend }),
    }, t(trend === 'speed' ? 'trendSpeed' : 'trendContext'));
  }));

  const rate = (v) => (Number.isFinite(v) ? v.toFixed(1) : '—');
  const turn = summarizeTurn(data.steps, data.checkpoints);
  const subText = speed
    ? (Number.isFinite(tps.sessionTps) ? fmt('avgSpeedInline', { avg: rate(tps.sessionTps) }) : '')
    : (turn && turn.growth !== null ? fmt('deltaThisTurn', { delta: `${turn.growth >= 0 ? '+' : ''}${formatTokens(turn.growth)}` }) : '');

  const heading = el(`h3.chart-heading${speed ? '.has-tip' : ''}`, t(speed ? 'speed' : 'contextTrend'));
  if (speed) {
    attachTip(heading, [
      fmt('speedTip', { n: tps.measuredStepCount || 0, total: data.sessionTotals?.plannerSteps || 0 }),
      t(data.hooksActive ? 'noteHooksActive' : 'noteHooksInactive'),
    ].join('\n'));
  }

  const bigNum = speed ? rate(tps.recentTps) : formatTokens(points.at(-1)?.value);
  const unit = speed ? 'tok/s' : 'tokens';
  const chartHeight = ctx.width >= 580 ? 104 : 78;

  return el('section.chartbox',
    el('div.chartbox-head', heading, toggle),
    points.length
      ? el('div.chart-cap',
        el('div.bigval.num', bigNum, el('small', unit)),
        subText ? el('span.mini.num', subText) : null)
      : null,
    points.length
      ? sparkChart(points, {
        color: speed ? 'var(--dial)' : 'var(--chart-ctx)',
        height: chartHeight,
        endLabel: t('nowLabel'),
      })
      : el('div.empty.empty-sm', t(speed ? 'noSpeedData' : 'noConversation')));
}

const EXACT_TOOL_ACTIONS = {
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  cat: 'read',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  patch_file: 'edit',
  apply_patch: 'edit',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  run_command: 'terminal',
  bash: 'terminal',
  shell: 'terminal',
  execute_command: 'terminal',
  command_status: 'terminal',
  grep_search: 'search',
  grep: 'search',
  search_code: 'search',
  find_by_name: 'search',
  glob: 'search',
  codebase_search: 'search',
  list_dir: 'list',
  list_directory: 'list',
  ls: 'list',
  search_web: 'web',
  web_search: 'web',
  fetch_url: 'web',
  read_url_content: 'web',
  invoke_subagent: 'subagent',
  define_subagent: 'subagent',
  manage_subagents: 'subagent',
  send_message: 'message',
  post_message: 'message',
  read_board: 'board',
  swarm: 'swarm',
  swarm_wait: 'swarm',
  manage_task: 'task',
  schedule: 'schedule',
  ask_question: 'ask',
  update_focus: 'progress',
  update_steps: 'progress',
  run_workflow: 'workflow',
  search_marketplace: 'marketplace',
  call_mcp_tool: 'mcp',
  list_resources: 'mcp',
  read_resource: 'mcp',
  gemini_search_docs: 'docs',
  gemini_get_doc: 'docs',
};

function toolActionKey(name) {
  if (!name) return 'reply';
  const lower = String(name).toLowerCase();
  if (EXACT_TOOL_ACTIONS[lower]) return EXACT_TOOL_ACTIONS[lower];
  if (/^browser_|browser/.test(lower)) return 'browser';
  if (/docs|documentation/.test(lower)) return 'docs';
  if (/edit|replace|patch|modify/.test(lower)) return 'edit';
  if (/write|create|save/.test(lower)) return 'write';
  if (/read|view|open|cat/.test(lower)) return 'read';
  if (/run|cmd|command|exec|shell|bash|terminal|test/.test(lower)) return 'terminal';
  if (/search|grep|find|glob|query/.test(lower)) return 'search';
  if (/list|dir|ls/.test(lower)) return 'list';
  if (/web|fetch|url|http/.test(lower)) return 'web';
  if (/subagent|agent/.test(lower)) return 'subagent';
  if (/swarm/.test(lower)) return 'swarm';
  if (/mcp/.test(lower)) return 'mcp';
  return 'tool';
}

export function formatToolAction(name) {
  const dict = t('toolActions') || {};
  const key = toolActionKey(name);
  return dict[key] || name || dict.reply || 'Model reply';
}

function toolGlyphName(step) {
  if ((step.toolErrors || 0) > 0) return 'error';
  const key = toolActionKey(step.tools?.[0]);
  if (key === 'reply') return 'spark';
  if (key === 'edit' || key === 'write') return 'edit';
  if (key === 'read' || key === 'list' || key === 'docs' || key === 'board') return 'file';
  if (key === 'terminal' || key === 'task' || key === 'workflow') return 'terminal';
  if (key === 'search' || key === 'web' || key === 'marketplace') return 'search';
  return 'tool';
}

function renderPaperRecent(data, ctx) {
  const steps = data.steps || [];
  if (!steps.length) return null;
  const count = ctx.width >= 580 ? 5 : 3;
  const slice = steps.slice(-count);
  const expanded = ctx.state.view.overview.expandedStep;
  const privacy = ctx.state.prefs?.privacyMode === true;
  const all = el('button.jump-link', { type: 'button', onclick: () => ctx.actions.showCalls() },
    t('allCalls'), strokeIcon('right', 14));

  const items = [...slice].reverse().map((step) => {
    const idx = steps.indexOf(step);
    const prev = idx > 0 ? steps[idx - 1] : null;
    const hasErr = (step.toolErrors || 0) > 0;
    const delta = prev && Number.isFinite(step.contextTokens) && Number.isFinite(prev.contextTokens)
      ? step.contextTokens - prev.contextTokens
      : null;
    const deltaText = delta !== null
      ? `${delta >= 0 ? '+' : '−'}${formatTokens(Math.abs(delta))}`
      : (step.contextTokens ? formatTokens(step.contextTokens) : '—');
    const uniqueTools = [...new Set(step.tools || [])];
    const focusTool = (hasErr && step.failedTools?.[0]) || uniqueTools[0] || null;
    const actionName = formatToolAction(focusTool);
    const subParts = [];
    if (!privacy) {
      if (hasErr && step.failedTools?.length) {
        subParts.push(step.toolLabel && step.failedTools.length === 1 ? step.toolLabel : step.failedTools.join(', '));
      } else if (step.toolLabel) {
        subParts.push(step.toolLabel);
      } else if (focusTool) {
        subParts.push(focusTool);
      } else {
        subParts.push(shortModel(step.model || data.model?.name));
      }
    }
    if (uniqueTools.length > 1) subParts.push(`+${uniqueTools.length - 1}`);
    if (hasErr) subParts.push(fmt('failedBadge', { n: step.toolErrors }));
    const subText = subParts.join(' · ');
    const active = expanded === step.stepIndex;

    const rowBtn = el(`button.event${hasErr ? '.event-err' : ''}`, {
      type: 'button',
      'aria-expanded': String(active),
      onclick: () => ctx.actions.setView('overview', { expandedStep: active ? null : step.stepIndex }),
    },
    el(`span.glyph${hasErr ? '.glyph-err' : ''}`, strokeIcon(toolGlyphName(step), 14)),
    el('span.event-tool',
      el('span.event-name', { title: focusTool ? `${actionName} (${focusTool})` : actionName }, actionName),
      subText ? el('small.event-sub', { title: subText }, subText) : null),
    el('span.event-delta.num', deltaText),
    el('span.event-speed.num', formatDuration(step.elapsedSec)),
    strokeIcon(active ? 'down' : 'right', 14, 'ic event-chev'));

    if (!active) return rowBtn;

    const tpsText = step.tpsEligible && Number.isFinite(step.tps) ? `${step.tps.toFixed(1)} tok/s` : null;
    const detailHeader = [
      fmt('recentStepDetail', { step: step.stepIndex, model: actionName }),
      !privacy && step.toolLabel ? step.toolLabel : null,
      focusTool && focusTool !== step.toolLabel ? focusTool : null,
    ].filter(Boolean).join(' · ');
    const detail = el('div.event-detail',
      el('div.event-detail-line', detailHeader),
      el('div.event-detail-meta.num', [
        fmt('recentContextInline', { ctx: formatTokens(step.contextTokens ?? step.promptTokens ?? 0) }),
        fmt('recentOutputInline', { out: formatTokens(step.outputTokens || 0) }),
        tpsText,
        formatUsd(step.estimatedCostUsd),
      ].filter(Boolean).join(' · ')),
      hasErr && step.failedTools?.length
        ? el('div.event-detail-err', fmt('recentFailedInline', {
          tools: step.failedTools.map((fn) => `${formatToolAction(fn)} (${fn})`).join(', '),
        }))
        : null,
      el('button.event-detail-link', { type: 'button', onclick: () => ctx.actions.goToStep(step.stepIndex) },
        t('viewInCalls'), strokeIcon('right', 13)));

    return el('div.event-group', rowBtn, detail);
  });

  return el('section.recent',
    el('div.recent-head',
      el('div.recent-title-group',
        el('h3', t('recentCalls')),
        renderPaperFailurePill(data, ctx)),
      all),
    el('div.event-list', items));
}

function renderPaperDiagnostics(data, ctx) {
  const open = ctx.state.view.overview.showDetails === true;
  const turn = summarizeTurn(data.steps, data.checkpoints);
  const comp = data.compaction || {};
  const subCount = data.subagents?.members?.length || 0;
  const summaryParts = [];
  if (turn) summaryParts.push(fmt('turnN', { n: turn.turnIndex }));
  if (comp.count > 0) summaryParts.push(`${t('compactions')} ${comp.count}`);
  if (subCount > 0) summaryParts.push(fmt('subagentsTitle', { n: subCount }));

  const toggleBtn = el('button.details-toggle', {
    type: 'button',
    'aria-expanded': String(open),
    onclick: () => ctx.actions.setView('overview', { showDetails: !open }),
  },
  el('span.details-title', t('moreDetails')),
  summaryParts.length ? el('span.details-summary', summaryParts.join(' · ')) : null,
  el('span.details-action', t(open ? 'hideDetails' : 'expandDetails'), strokeIcon(open ? 'down' : 'right', 14)));

  if (!open) return el('section.details-disclosure', toggleBtn);

  return el('section.details-disclosure.open',
    toggleBtn,
    el('div.details-body',
      el('div.overview-grid',
        el('div.col-main', renderComposition(data, ctx), renderTurn(data), renderWindowDetails(data)),
        el('div.col-side', renderHogs(data, ctx), renderSubagents(data, ctx)))));
}

function renderPaperOverview(container, data, ctx) {
  mount(container,
    el('div.blocks',
      el('div.blocks-hero', renderPaperHero(data)),
      renderPaperTrend(data, ctx)),
    renderPaperRecent(data, ctx),
    renderPaperDiagnostics(data, ctx));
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
  if (ctx.state.prefs?.uiStyle === 'classic') {
    renderClassicOverview(container, data, ctx);
  } else {
    renderPaperOverview(container, data, ctx);
  }
  tickOverview(ctx.state);
}
