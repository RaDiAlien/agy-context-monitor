// Usage tab: range selector, KPIs, stacked daily/hourly chart (linear/log), heatmap, rankings.
import { t, fmt, isZh } from './i18n.js';
import { displayModel, el, formatAxisTokens, formatDuration, formatTokens, formatUsd, mount, paletteColor, shortModel } from './format.js';
import { attachTip, heatmap, mdIcon, stackedBars } from './charts.js';

const RANGES = [1, 7, 14, 30, 90];
const RANKS = ['model', 'workspace', 'session', 'surface'];

function kpi(label, value, tip) {
  const node = el('div.tile', el('div.tile-label', label), el('div.tile-value', el('span.num', value)));
  if (tip) attachTip(node, tip);
  return node;
}

function seriesLabel(item, granularity) {
  if (granularity === 'hour') return `${item.key.slice(11, 13)}h`;
  return item.key.slice(5).replace('-', '/');
}

const MAX_STACK_MODELS = 6;

/** Top models of the range (by fresh tokens), the rest folded into "Other". */
function stackModels(range, includeCache) {
  const totals = new Map();
  for (const item of range.series) {
    for (const [name, m] of Object.entries(item.models || {})) {
      totals.set(name, (totals.get(name) || 0) + m.input + m.output + (includeCache ? m.cache : 0));
    }
  }
  const ranked = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, MAX_STACK_MODELS).map(([name], i) => ({ name, color: paletteColor(name, i) }));
  return { top, hasOther: ranked.length > MAX_STACK_MODELS };
}

function renderChart(range, ctx) {
  const view = ctx.state.view.usage;
  const scale = ctx.state.prefs?.chartScale || 'linear';
  const granularity = range.granularity;
  const byModel = view.stack === 'model';
  const models = byModel ? stackModels(range, view.includeCache) : null;
  const topNames = new Set(models?.top.map((m) => m.name) || []);
  const bars = range.series.map((item) => {
    let parts;
    if (byModel) {
      const val = (m) => (m ? m.input + m.output + (view.includeCache ? m.cache : 0) : 0);
      parts = models.top.map((m) => ({ value: val(item.models?.[m.name]), color: m.color }));
      if (models.hasOther) {
        const other = Object.entries(item.models || {}).filter(([n]) => !topNames.has(n)).reduce((a, [, m]) => a + val(m), 0);
        parts.push({ value: other, color: 'var(--p8)' });
      }
    } else {
      parts = [
        { value: item.inputTokens, color: 'var(--c-fresh)' },
        { value: item.outputTokens, color: 'var(--c-output)' },
      ];
      if (view.includeCache) parts.push({ value: item.cacheReadTokens, color: 'var(--c-cached)' });
    }
    const modelLines = byModel
      ? `\n${Object.entries(item.models || {})
        .map(([n, m]) => [n, m.input + m.output + (view.includeCache ? m.cache : 0)])
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([n, v]) => `· ${displayModel(n)} ${formatTokens(v)}`)
        .join('\n')}`
      : '';
    const label = granularity === 'hour' ? `${item.key.slice(0, 10)} ${item.key.slice(11, 13)}:00` : item.key;
    return {
      label: seriesLabel(item, granularity),
      parts,
      tip: fmt('barTip', {
        label,
        fresh: formatTokens(item.freshTokens),
        input: formatTokens(item.inputTokens),
        out: formatTokens(item.outputTokens),
        cache: formatTokens(item.cacheReadTokens),
        calls: item.steps,
        cost: formatUsd(item.estimatedCostUsd),
      }) + modelLines,
    };
  });

  const stackLabels = t('stackBy');
  const controls = el('div.head-actions',
    el('div.seg-control.seg-sm',
      ...['type', 'model'].map((v) => el(`button.seg-btn${(view.stack || 'type') === v ? '.active' : ''}`, {
        type: 'button', onclick: () => ctx.actions.setView('usage', { stack: v }),
      }, stackLabels[v]))),
    el(`button.filter-chip.filter-chip-sm${view.includeCache ? '.active' : ''}`, {
      type: 'button', onclick: () => ctx.actions.setView('usage', { includeCache: !view.includeCache }),
    }, t('includeCache')),
    el('div.seg-control.seg-sm',
      ...['linear', 'log'].map((s) => el(`button.seg-btn${scale === s ? '.active' : ''}`, {
        type: 'button', onclick: () => ctx.actions.updatePreference({ chartScale: s }),
      }, t(s === 'log' ? 'scaleLog' : 'scaleLinear')))),
  );

  const legend = byModel
    ? el('div.legend',
      ...models.top.map((m) => el('span.legend-item', el('i.swatch', { style: { background: m.color } }),
        models.top.filter((o) => shortModel(o.name) === shortModel(m.name)).length > 1 ? displayModel(m.name) : shortModel(m.name))),
      models.hasOther ? el('span.legend-item', el('i.swatch', { style: { background: 'var(--p8)' } }), t('otherModels')) : null)
    : el('div.legend',
      el('span.legend-item', el('i.swatch', { style: { background: 'var(--c-fresh)' } }), t('freshInput')),
      el('span.legend-item', el('i.swatch', { style: { background: 'var(--c-output)' } }), t('output')),
      view.includeCache ? el('span.legend-item', el('i.swatch', { style: { background: 'var(--c-cached)' } }), t('cacheRead')) : null,
    );

  // `.usage-grid` switches to 1.5fr / 1fr at 860px; size the SVG to the main column.
  const mainColW = ctx.width >= 860 ? Math.floor((ctx.width - 12) * 0.6) : ctx.width;
  const chartHeading = el('h3.card-title.has-tip', chartTitle(range));
  attachTip(chartHeading, [scale === 'log' ? t('logNote') : '', t('usageHint')].filter(Boolean).join('\n'));
  return el('section.card',
    el('header.card-head', chartHeading, controls),
    el('div.chart-box', stackedBars(bars, {
      width: Math.max(220, mainColW - 30),
      height: 160,
      scale,
      fmt: formatAxisTokens,
    })),
    legend,
  );
}

function periodLabel(range) {
  if (range.granularity === 'hour') return range.startKey ? range.startKey.slice(0, 10) : '';
  const fmtKey = (k) => (k ? k.slice(5).replace('-', '/') : '');
  return `${fmtKey(range.startKey)} – ${fmtKey(range.endKey)}`;
}

function chartTitle(range) {
  if (range.offset > 0) return periodLabel(range);
  return range.granularity === 'hour' ? t('chartToday') : fmt('chartDays', { n: range.days });
}

function renderPager(range, ctx) {
  const offset = ctx.state.historyOffset || 0;
  return el('div.pager',
    el('button.icon-btn.pager-btn', { type: 'button', title: t('pagePrev'), 'aria-label': t('pagePrev'), onclick: () => ctx.actions.setHistoryOffset(offset + 1) }, mdIcon('chevronLeft', 18)),
    el('span.pager-label.num', periodLabel(range)),
    el('button.icon-btn.pager-btn', { type: 'button', title: t('pageNext'), 'aria-label': t('pageNext'), disabled: offset === 0, onclick: () => ctx.actions.setHistoryOffset(Math.max(0, offset - 1)) }, mdIcon('chevronRight', 18)),
    offset > 0 ? el('button.mini-btn.mini-btn-text', { type: 'button', onclick: () => ctx.actions.setHistoryOffset(0) }, t('pageLatest')) : null,
  );
}

function renderHeatmap(days, ctx) {
  if (!days?.length) return null;
  const monthNames = isZh() ? null : ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const svgNode = heatmap(days.map((d) => ({
    date: d.date,
    value: d.freshTokens,
    tip: fmt('heatTip', { date: d.date, fresh: formatTokens(d.freshTokens), calls: d.steps }),
  })), {
    cell: ctx.width > 520 ? 12 : 10,
    gap: 2,
    monthLabel: (m) => (monthNames ? monthNames[m] : `${m}月`),
  });
  const active = days.filter((d) => d.steps > 0).length;
  return el('section.card',
    el('header.card-head', el('h3.card-title', t('heatmapTitle')), el('span.muted.small', fmt('activeDays', { n: active }))),
    el('div.heatmap-wrap', svgNode),
    el('div.heat-legend', el('span.muted.small', t('less')), ...[0, 1, 2, 3, 4].map((l) => el(`i.hm-swatch.hm-${l}`)), el('span.muted.small', t('more'))),
  );
}

function rankRows(range, rank, ctx) {
  let items;
  if (rank === 'model') {
    items = range.byModel.map((m, i) => ({ name: displayModel(m.model), color: paletteColor(m.model, i), row: m, sub: m.agentSteps ? fmt('agentShare', { n: m.agentSteps }) : '' }));
  } else if (rank === 'workspace') {
    items = range.byWorkspace.map((w, i) => ({ name: w.workspace, icon: 'folder', color: paletteColor(w.workspace, i), row: w, sub: fmt('convs', { n: w.conversations }) }));
  } else if (rank === 'surface') {
    const names = { desktop: 'Desktop', ide: 'IDE', cli: 'CLI' };
    items = range.bySurface.map((s, i) => ({ name: names[s.surface] || s.surface, color: paletteColor(s.surface, i), row: s, sub: fmt('convs', { n: s.conversations }) }));
  } else {
    items = range.sessions.slice(0, 30).map((s, i) => {
      const id = s.conversationId.replace(/^archived:/, '');
      let name;
      let icon = null;
      if (s.archived) {
        name = `${t('archivedSession')} · ${id.slice(0, 8)}`;
        icon = 'archive';
      } else if (s.kind === 'agent') {
        name = `${t('agentPrefix')} · ${id.slice(0, 8)}`;
      } else {
        name = s.title || id.slice(0, 8);
      }
      return {
        name,
        icon,
        color: paletteColor(s.model, i),
        row: s,
        sub: shortModel(s.model),
        onclick: s.archived ? null : () => ctx.actions.selectConversation(s.conversationId),
      };
    });
  }
  if (!items.length) return el('div.empty.empty-sm', t('noUsage'));
  const max = Math.max(...items.map((it) => it.row.freshTokens), 1);
  const total = items.reduce((a, it) => a + it.row.freshTokens, 0) || 1;
  return el('div.rank-list.rank-list-lg',
    ...items.map((it) => {
      const r = it.row;
      const node = el(`div.rank-row${it.onclick ? '.clickable' : ''}`, { onclick: it.onclick || null },
        el('i.swatch', { style: { background: it.color } }),
        el('span.rank-name', el('span.rank-title', it.icon ? mdIcon(it.icon, 13) : null, it.name), it.sub ? el('span.rank-sub', it.sub) : null),
        el('span.rank-bar', el('span.rank-fill', { style: { width: `${(r.freshTokens / max) * 100}%`, background: it.color } })),
        el('span.rank-val.num', formatTokens(r.freshTokens)),
        el('span.rank-pct.num', formatUsd(r.estimatedCostUsd)),
      );
      attachTip(node, fmt('rankTip', {
        name: it.name,
        share: ((r.freshTokens / total) * 100).toFixed(1),
        input: formatTokens(r.inputTokens),
        out: formatTokens(r.outputTokens),
        cache: formatTokens(r.cacheReadTokens),
        hit: r.cacheHitRate,
        calls: r.steps,
        saved: formatUsd(r.cacheSavedUsd),
      }));
      return node;
    }));
}

const PERF_SORTS = {
  tps: (a, b) => (b.weightedTps ?? -1) - (a.weightedTps ?? -1),
  p50: (a, b) => (a.medianLatencySec ?? 9999) - (b.medianLatencySec ?? 9999),
  p95: (a, b) => (a.p95LatencySec ?? 9999) - (b.p95LatencySec ?? 9999),
  cache: (a, b) => (b.cacheHitRate ?? -1) - (a.cacheHitRate ?? -1),
  calls: (a, b) => (b.measuredSteps ?? 0) - (a.measuredSteps ?? 0),
};

function renderDailyBudget(budget) {
  if (!budget?.enabled) return null;
  const fmtVal = (v) => (budget.metric === 'freshTokens' ? formatTokens(v) : formatUsd(v));
  const statusLabels = t('budgetStatus');
  const clamped = Math.max(0, Math.min(100, budget.percent || 0));
  const remText = budget.percent >= 100
    ? fmt('budgetOver', { v: fmtVal(Math.max(0, (budget.used || 0) - (budget.limit || 0))) })
    : fmt('budgetRemaining', { v: fmtVal(budget.remaining || 0) });
  return el(`section.card.budget-card.budget-${budget.status || 'ok'}`,
    el('header.card-head',
      el('h3.card-title', mdIcon('budget', 15), t('budgetTodayTitle')),
      el('div.head-actions',
        el(`span.health-badge.health-${budget.status === 'exceeded' ? 'warning' : (budget.status === 'warning' ? 'attention' : 'healthy')}`,
          statusLabels[budget.status] || budget.status),
        el('span.num.small.muted', `${fmtVal(budget.used)} / ${fmtVal(budget.limit)} · ${remText}`))),
    el('div.budget-track',
      el('span.budget-fill', { style: { width: `${clamped}%` } }),
      budget.warnPercent && budget.warnPercent < 100
        ? el('span.budget-mark', { style: { left: `${budget.warnPercent}%` } })
        : null),
  );
}

function renderModelPerf(range, ctx) {
  const perf = (range.modelPerf || []).filter((m) => m.measuredSteps > 0);
  const title = el('h3.card-title.has-tip', t('modelPerfTitle'));
  attachTip(title, t('modelPerfHint'));
  if (!perf.length) {
    return el('section.card',
      el('header.card-head', title),
      el('div.empty.empty-sm', t('noModelPerf')));
  }
  const sortKey = PERF_SORTS[ctx.state.view.usage.perfSort] ? ctx.state.view.usage.perfSort : 'tps';
  const sorted = [...perf].sort(PERF_SORTS[sortKey]);
  const maxTps = Math.max(...perf.map((m) => m.weightedTps || 0), 1);
  const cols = t('perfCol');
  const th = (key, label, num = true) => el(`th${num ? '.num' : ''}${sortKey === key ? '.sorted' : ''}`, {
    scope: 'col',
    tabindex: key ? 0 : null,
    onclick: key ? () => ctx.actions.setView('usage', { perfSort: key }) : null,
  }, label, sortKey === key ? el('span.sort-arrow', key === 'p50' || key === 'p95' ? '▲' : '▼') : null);

  const rows = sorted.map((m, i) => {
    const color = paletteColor(m.model, i);
    const row = el('tr',
      el('td.perf-model-cell',
        el('span.perf-model-name', el('i.swatch', { style: { background: color } }), shortModel(m.model))),
      el('td.num',
        el('span.result-cell',
          el('span.result-bar', el('span', { style: { width: `${((m.weightedTps || 0) / maxTps) * 100}%`, background: color } })),
          m.weightedTps !== null ? m.weightedTps.toFixed(1) : '--')),
      el('td.num', m.medianLatencySec !== null ? formatDuration(m.medianLatencySec) : '--'),
      el('td.num.col-time', m.p95LatencySec !== null ? formatDuration(m.p95LatencySec) : '--'),
      el('td.num', `${m.cacheHitRate}%`),
      el('td.num.col-cost.muted', String(m.measuredSteps)),
    );
    attachTip(row, fmt('perfRowTip', {
      model: displayModel(m.model),
      tps: m.weightedTps !== null ? m.weightedTps.toFixed(1) : '--',
      measured: m.measuredSteps,
      total: m.totalSteps,
      p50: m.medianLatencySec !== null ? formatDuration(m.medianLatencySec) : '--',
      p95: m.p95LatencySec !== null ? formatDuration(m.p95LatencySec) : '--',
      avgOut: m.avgOutputTokens !== null ? formatTokens(m.avgOutputTokens) : '--',
      cache: m.cacheHitRate,
    }));
    return row;
  });

  return el('section.card.card-flush',
    el('header.card-head', title, el('span.badge.num', String(perf.length))),
    el('div.table-wrap',
      el('table.data-table.perf-table',
        el('thead', el('tr',
          th('', cols.model, false),
          th('tps', cols.tps),
          th('p50', cols.p50),
          th('p95', cols.p95),
          th('cache', cols.cache),
          th('calls', cols.calls),
        )),
        el('tbody', rows))),
  );
}

export function renderUsage(container, history, ctx) {
  const view = ctx.state.view.usage;
  const currentRange = ctx.state.historyRange;
  const rangeLabels = t('ranges');
  const rangeControl = el('div.seg-control.seg-wide',
    ...RANGES.map((d) => el(`button.seg-btn${currentRange === d ? '.active' : ''}`, {
      type: 'button', onclick: () => ctx.actions.updatePreference({ historyRange: d }),
    }, rangeLabels[d])));

  const range = history?.range;
  if (!range) {
    mount(container, rangeControl, el('div.skeleton-stack', el('div.skeleton.sk-row'), el('div.skeleton.sk-card'), el('div.skeleton.sk-card')));
    return;
  }

  const tot = range.totals;
  const perDay = range.days > 1 && tot.activeDays ? tot.freshTokens / tot.activeDays : null;
  const kpis = el('div.tiles',
    kpi(t('freshInOut'), formatTokens(tot.freshTokens),
      `${perDay ? fmt('perActiveDay', { v: formatTokens(perDay) }) : fmt('callsCount', { n: tot.steps })}\n${fmt('kpiFreshTip', { input: formatTokens(tot.inputTokens), out: formatTokens(tot.outputTokens) })}`),
    kpi(t('output'), formatTokens(tot.outputTokens), fmt('callsCount', { n: tot.steps })),
    kpi(t('cacheRead'), formatTokens(tot.cacheReadTokens), fmt('hitRate', { v: tot.cacheHitRate })),
    kpi(t('estCost'), formatUsd(tot.estimatedCostUsd),
      [tot.cacheSavedUsd >= 0.01 ? fmt('savedPct', { usd: formatUsd(tot.cacheSavedUsd), pct: tot.cacheSavedPercent }) : '', t('costTip')].filter(Boolean).join('\n')),
  );

  const rankLabels = t('ranks');
  const rankCard = el('section.card',
    el('header.card-head', el('h3.card-title', t('rankings')),
      el('div.seg-control.seg-sm', ...RANKS.map((r) => el(`button.seg-btn${view.rank === r ? '.active' : ''}`, {
        type: 'button', onclick: () => ctx.actions.setView('usage', { rank: r }),
      }, rankLabels[r])))),
    el('div.rank-head', el('span', t('colName')), el('span.num', t('freshInOut')), el('span.num', t('colCost'))),
    rankRows(range, view.rank, ctx),
  );

  const summaryNode = el('div.subhead.has-tip', fmt('rangeSummary', { convs: tot.userConversations, agents: tot.conversations - tot.userConversations, days: tot.activeDays }));
  attachTip(summaryNode, [
    range.ledgerConversations ? fmt('ledgerNote', { n: range.ledgerConversations }) : '',
    t('usageHint'),
  ].filter(Boolean).join('\n'));

  const sources = Array.isArray(history.sources) ? history.sources : [];
  const relevantSources = sources.filter((s) => s.detected || s.enabled === false);
  const showSourceChips = relevantSources.length > 1 || relevantSources.some((s) => !s.enabled);
  const shortNames = t('surfaceShort');
  const sourceChips = showSourceChips
    ? el('div.source-chips',
      ...relevantSources.map((s) => {
        const name = shortNames[s.surface] || s.surface.toUpperCase();
        const status = !s.detected
          ? t('sourceNotFound')
          : (s.enabled ? fmt('sourceDetected', { n: s.totalConversations }) : fmt('sourceExcluded', { n: s.excludedConversations || s.totalConversations }));
        const btn = el(`button.filter-chip.filter-chip-sm${s.enabled ? '.active' : ''}`, {
          type: 'button',
          onclick: () => ctx.actions.updatePreference({ enabledSurfaces: { [s.surface]: !s.enabled } }),
        }, name, el('span.count', String(s.totalConversations || 0)));
        attachTip(btn, fmt('sourceChipTip', { name, status }));
        return btn;
      }))
    : null;

  mount(container,
    rangeControl,
    el('div.usage-subbar',
      renderPager(range, ctx),
      sourceChips,
      summaryNode),
    renderDailyBudget(history.dailyBudget),
    kpis,
    el('div.usage-grid',
      el('div.col-main', renderChart(range, ctx), renderModelPerf(range, ctx), renderHeatmap(history.heatmap, ctx)),
      el('div.col-side', rankCard),
    ),
  );
}
