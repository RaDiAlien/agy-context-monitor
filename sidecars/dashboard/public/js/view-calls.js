// Calls tab: context growth chart, searchable / filterable per-model-call table with turn
// separators and compaction rows, plus a per-tool ranking view.
import { t, fmt } from './i18n.js';
import { el, formatAxisTokens, formatDuration, formatMs, formatTokens, formatUsd, mount, shortModel } from './format.js';
import { attachTip, growthChart, mdIcon } from './charts.js';

const COLUMNS = [
  { key: 'stepIndex', label: '#', cls: 'col-idx' },
  { key: 'model', labelKey: 'colModel', cls: 'col-model' },
  { key: 'contextTokens', labelKey: 'colContext', num: true },
  { key: 'cacheHitRate', labelKey: 'colCache', num: true },
  { key: 'outputTokens', labelKey: 'colOutput', num: true },
  { key: 'elapsedSec', labelKey: 'colTime', num: true, cls: 'col-time' },
  { key: 'tps', label: 'tok/s', num: true },
  { key: 'estimatedCostUsd', labelKey: 'colCost', num: true, cls: 'col-cost' },
];

const FILTERS = ['all', 'tools', 'errors', 'bust', 'idle', 'slow', 'lowCache'];
const IDLE_GAP_MS = 5 * 60 * 1000;
const GROWTH_POINTS = 240;

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Idle time before each call (gap since the previous call finished), in ms. */
export function computeGaps(steps) {
  const gaps = new Map();
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const cur = steps[i];
    if (!prev.createdAtMs || !cur.createdAtMs) continue;
    const prevEnd = prev.createdAtMs + Math.round((prev.elapsedSec || 0) * 1000);
    gaps.set(cur.stepIndex, Math.max(0, cur.createdAtMs - prevEnd));
  }
  return gaps;
}

function classify(steps, gaps) {
  const eligible = steps.filter((s) => s.tpsEligible && s.tps !== null).map((s) => s.tps);
  const med = median(eligible);
  return (s) => ({
    tools: s.toolCount > 0,
    errors: (s.toolErrors || 0) > 0,
    bust: Boolean(s.cacheBust),
    idle: (gaps.get(s.stepIndex) || 0) >= IDLE_GAP_MS,
    slow: med !== null && s.tpsEligible && s.tps !== null && s.tps < med * 0.6,
    lowCache: (s.promptTokens || 0) >= 20_000 && s.cacheHitRate < 50,
  });
}

/** `#123` / `123` jumps to a step; other text matches tool names and the model. */
export function matchesSearch(step, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return true;
  const idx = /^#?(\d+)$/.exec(q);
  if (idx) return String(step.stepIndex) === idx[1];
  if ((step.model || '').toLowerCase().includes(q)) return true;
  return (step.tools || []).some((name) => name.toLowerCase().includes(q));
}

function cellValue(step, key) {
  const v = step[key];
  if (key === 'tps') return step.tpsEligible && v !== null ? v : -1;
  if (key === 'elapsedSec') return v ?? -1;
  if (key === 'model') return step.model || '';
  return v ?? 0;
}

function viewToggle(view, ctx) {
  const labels = t('callsViews');
  return el('div.seg-control.seg-sm',
    ...['list', 'tools'].map((v) => el(`button.seg-btn${view.subView === v ? '.active' : ''}`, {
      type: 'button', onclick: () => ctx.actions.setView('calls', { subView: v }),
    }, labels[v])));
}

// ------------------------------------------------------------------ growth chart

function renderGrowth(data, ctx) {
  const steps = (data.steps || []).filter((s) => (s.contextTokens || 0) > 0).slice(-GROWTH_POINTS);
  if (steps.length < 2) return null;
  const cps = data.checkpoints || [];
  const drops = [];
  steps.forEach((s, i) => {
    if (i > 0 && cps.some((c) => c.stepIndex > steps[i - 1].stepIndex && c.stepIndex < s.stepIndex)) drops.push(i);
  });
  const cap = data.context?.totalTokens || null;
  const points = steps.map((s) => {
    const mark = (s.toolErrors || 0) > 0 ? 'error' : s.cacheBust ? 'bust' : null;
    const extra = [
      s.cacheBust ? `\n· ${t('bust')[s.cacheBustReason] || ''}` : '',
      s.toolErrors ? `\n· ${fmt('toolErrTip', { n: s.toolErrors })}` : '',
      s.tools?.length ? `\n${fmt('toolsTip', { list: s.tools.join(', ') })}` : '',
    ].join('');
    return {
      value: s.contextTokens,
      label: `#${s.stepIndex}`,
      mark,
      tip: fmt('growthTip', {
        step: s.stepIndex,
        ctx: formatTokens(s.contextTokens),
        cap: cap ? fmt('growthCapLine', { cap: formatTokens(cap) }) : '',
        out: formatTokens(s.outputTokens),
        hit: s.cacheHitRate,
        extra,
      }),
    };
  });
  const width = Math.max(220, ctx.width - 30);
  const legend = el('div.legend',
    el('span.legend-item', el('i.swatch.swatch-line'), t('colContext')),
    cap ? el('span.legend-item', el('i.swatch.swatch-dash'), formatTokens(cap)) : null,
    drops.length ? el('span.legend-item', el('i.swatch.swatch-drop'), t('growthLegendDrop')) : null,
    points.some((p) => p.mark === 'bust') ? el('span.legend-item', el('i.swatch.swatch-dot-bust'), t('growthLegendBust')) : null,
    points.some((p) => p.mark === 'error') ? el('span.legend-item', el('i.swatch.swatch-dot-error'), t('growthLegendError')) : null,
  );
  return el('div.growth-wrap',
    el('div.chart-box', growthChart(points, { width, height: ctx.width >= 700 ? 150 : 120, fmt: formatAxisTokens, capacity: cap, drops })),
    legend);
}

// ------------------------------------------------------------------ tools ranking

const TOOL_SORTS = {
  calls: (a, b) => b.calls - a.calls,
  errors: (a, b) => b.errors - a.errors || b.calls - a.calls,
  result: (a, b) => b.resultTokens - a.resultTokens,
  avg: (a, b) => (b.avgMs ?? -1) - (a.avgMs ?? -1),
  max: (a, b) => (b.maxMs || 0) - (a.maxMs || 0),
};

function renderTools(data, ctx) {
  const view = ctx.state.view.calls;
  const tools = data.insights?.tools || [];
  const cols = t('toolCol');
  const title = el('h3.card-title.has-tip', t('callsTitle'));
  attachTip(title, t('toolsHint'));
  const head = el('header.card-head', title, viewToggle(view, ctx));
  if (!tools.length) {
    mount(ctx.container, el('section.card.card-flush', head, el('div.empty.empty-sm', t('noTools'))));
    return;
  }
  const sortKey = TOOL_SORTS[view.toolSort] ? view.toolSort : 'calls';
  const sorted = [...tools].sort(TOOL_SORTS[sortKey]);
  const maxCalls = Math.max(...tools.map((x) => x.calls), 1);
  const maxResult = Math.max(...tools.map((x) => x.resultTokens), 1);
  const th = (key, label, num = true) => el(`th${num ? '.num' : ''}${sortKey === key ? '.sorted' : ''}`, {
    scope: 'col',
    tabindex: key ? 0 : null,
    onclick: key ? () => ctx.actions.setView('calls', { toolSort: key }) : null,
  }, label, sortKey === key ? el('span.sort-arrow', '▼') : null);
  const totalCalls = tools.reduce((a, x) => a + x.calls, 0);
  const totalErrors = tools.reduce((a, x) => a + x.errors, 0);
  const totalResult = tools.reduce((a, x) => a + x.resultTokens, 0);
  const rows = sorted.map((x) => {
    const row = el(`tr${x.errors ? '.row-err' : ''}`,
      el('td.tool-name',
        el('span.mono', x.name),
        el('span.tool-bar', el('span', { style: { width: `${(x.calls / maxCalls) * 100}%` } }))),
      el('td.num', String(x.calls)),
      el(`td.num${x.errors ? '.cell-warn' : '.muted'}`, x.errors ? String(x.errors) : '0'),
      el('td.num', el('span.result-cell',
        el('span.result-bar', el('span', { style: { width: `${(x.resultTokens / maxResult) * 100}%` } })),
        formatTokens(x.resultTokens))),
      el('td.num', x.avgMs !== null ? formatMs(x.avgMs) : '--'),
      el('td.num.col-time', x.maxMs ? formatMs(x.maxMs) : '--'),
    );
    attachTip(row, fmt('toolRowTip', {
      name: x.name, calls: x.calls, errors: x.errors, bg: x.background || 0,
      result: formatTokens(x.resultTokens), avg: x.avgMs !== null ? formatMs(x.avgMs) : '--', max: x.maxMs ? formatMs(x.maxMs) : '--',
    }));
    return row;
  });
  mount(ctx.container,
    el('section.card.card-flush',
      head,
      el('div.summary-line',
        el('span', `${tools.length} · ${fmt('callsCount', { n: totalCalls })}`),
        totalErrors ? el('span.summary-item.warn-text', mdIcon('error', 14), String(totalErrors)) : null,
        el('span', `≈ ${formatTokens(totalResult)}`)),
      el('div.table-wrap', el('table.data-table.tools-table',
        el('thead', el('tr', th('', cols.name, false), th('calls', cols.calls), th('errors', cols.errors), th('result', cols.result), th('avg', cols.avg), th('max', cols.max))),
        el('tbody', rows))),
    ));
}

// ------------------------------------------------------------------ entry

export function renderCalls(container, data, ctx) {
  const view = ctx.state.view.calls;
  if (!data) {
    mount(container, el('div.skeleton-stack', el('div.skeleton.sk-row'), el('div.skeleton.sk-card')));
    return;
  }
  if (view.subView === 'tools') {
    renderTools(data, { ...ctx, container });
    return;
  }
  const steps = data?.steps || [];
  const gaps = computeGaps(steps);
  const flags = classify(steps, gaps);
  const searched = view.search ? steps.filter((s) => matchesSearch(s, view.search)) : steps;
  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? searched.length : searched.filter((s) => flags(s)[f]).length]));
  const filtered = view.filter === 'all' ? searched : searched.filter((s) => flags(s)[view.filter]);

  const dir = view.sortDir === 'asc' ? 1 : -1;
  const sorted = [...filtered].sort((a, b) => {
    const va = cellValue(a, view.sortKey);
    const vb = cellValue(b, view.sortKey);
    if (typeof va === 'string') return va.localeCompare(vb) * dir || (a.stepIndex - b.stepIndex) * dir;
    return (va - vb) * dir || (a.stepIndex - b.stepIndex) * dir;
  });
  const naturalOrder = view.sortKey === 'stepIndex' && view.filter === 'all' && !view.search;
  const shown = sorted.slice(0, view.limit);

  // Toolbar
  const labels = { ...t('filters'), ...t('filtersV14') };
  const search = el('input.search-input', {
    id: 'calls-search',
    type: 'search',
    placeholder: t('searchPlaceholder'),
    value: view.search || '',
    autocomplete: 'off',
    spellcheck: 'false',
    oninput: (e) => ctx.actions.setView('calls', { search: e.target.value.slice(0, 64), limit: 120 }),
  });
  const toolbar = el('div.toolbar',
    search,
    el('div.chip-group', ...FILTERS.map((f) => el(`button.filter-chip${view.filter === f ? '.active' : ''}${f === 'errors' && counts.errors ? '.chip-alert' : ''}`, {
      type: 'button',
      disabled: f !== 'all' && counts[f] === 0 && view.filter !== f,
      onclick: () => ctx.actions.setView('calls', { filter: f, limit: 120 }),
    }, labels[f], el('span.count', String(counts[f]))))),
  );

  const eligible = steps.filter((s) => s.tpsEligible && s.tps !== null);
  const med = median(eligible.map((s) => s.tps));
  const totalCost = steps.reduce((a, s) => a + (s.estimatedCostUsd || 0), 0);
  const errorCalls = steps.filter((s) => (s.toolErrors || 0) > 0).length;
  const summary = el('div.summary-line',
    el('span', fmt('callsCount', { n: steps.length })),
    med !== null ? el('span', fmt('medianTps', { v: med.toFixed(0) })) : null,
    el('span', `≈ ${formatUsd(totalCost)}`),
    data.sessionTotals?.cacheBustCount ? el('span.summary-item.warn-text', mdIcon('bolt', 14), fmt('bustCount', { n: data.sessionTotals.cacheBustCount })) : null,
    errorCalls ? el('span.summary-item.crit-text', mdIcon('error', 14), String(errorCalls)) : null,
  );

  // Header
  const thead = el('thead', el('tr', ...COLUMNS.map((col) => {
    const active = view.sortKey === col.key;
    return el(`th${col.num ? '.num' : ''}${col.cls ? `.${col.cls}` : ''}${active ? '.sorted' : ''}`, {
      scope: 'col',
      tabindex: 0,
      'aria-sort': active ? (view.sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
      onclick: () => ctx.actions.setView('calls', {
        sortKey: col.key,
        sortDir: active ? (view.sortDir === 'asc' ? 'desc' : 'asc') : (col.key === 'model' ? 'asc' : 'desc'),
      }),
    }, col.label ?? t(col.labelKey), active ? el('span.sort-arrow', view.sortDir === 'asc' ? '▲' : '▼') : null);
  })));

  // Rows
  const reasons = t('reasons');
  const sources = t('timingSources');
  const bust = t('bust');
  const tbody = el('tbody');
  const checkpoints = naturalOrder ? [...(data.checkpoints || [])].sort((a, b) => b.stepIndex - a.stepIndex) : [];
  let cpIdx = 0;
  let lastTurn = null;
  const colSpan = COLUMNS.length;
  const turnTimes = new Map();
  for (const s of steps) if (!turnTimes.has(s.turnIndex) && s.createdAtMs) turnTimes.set(s.turnIndex, s.createdAtMs);
  const focusStep = /^#?(\d+)$/.exec((view.search || '').trim())?.[1];

  for (const s of shown) {
    if (naturalOrder) {
      while (cpIdx < checkpoints.length && checkpoints[cpIdx].stepIndex > s.stepIndex) {
        const cp = checkpoints[cpIdx++];
        tbody.appendChild(el('tr.row-checkpoint', el('td', { colspan: colSpan },
          mdIcon('compress', 14), `${cp.manual ? t('manualCompact') : t('autoCompact')} · ${fmt('compactRow', { from: formatTokens(cp.triggerTokens), to: formatTokens(cp.summaryTokens) })}`)));
      }
      if (s.turnIndex !== lastTurn) {
        lastTurn = s.turnIndex;
        const ts = turnTimes.get(s.turnIndex);
        const time = ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        tbody.appendChild(el('tr.row-turn', el('td', { colspan: colSpan }, `${fmt('turnN', { n: s.turnIndex })}${time ? ` · ${time}` : ''}`)));
      }
    }
    const f = flags(s);
    const tpsText = s.tpsEligible && s.tps !== null ? s.tps.toFixed(1) : (reasons[s.tpsExcludedReason] || '--');
    const hitLabel = s.cacheHitRate >= 99 && s.cacheHitRate < 100
      ? `${s.cacheHitRate.toFixed(1)}%`
      : `${s.cacheHitRate.toFixed(0)}%`;
    const cacheCell = el(`td.num${s.cacheBust ? '.cell-warn' : s.cacheHitRate < 50 && (s.promptTokens || 0) >= 20_000 ? '.cell-dim-warn' : ''}`,
      hitLabel, s.cacheBust ? mdIcon('bolt', 13) : null);
    const gap = gaps.get(s.stepIndex) || 0;
    const cacheTip = [s.cacheBust ? bust[s.cacheBustReason] || s.cacheBustReason || '' : '', f.idle ? fmt('idleTip', { gap: formatMs(gap) }) : '']
      .filter(Boolean).join('\n');
    if (cacheTip) attachTip(cacheCell, cacheTip);
    const timeCell = el('td.num.col-time', s.elapsedSec !== null ? formatDuration(s.elapsedSec) : '--');
    attachTip(timeCell, sources[s.timingSource] || '');

    const idxCell = el('td.col-idx.mono', `#${s.stepIndex}`,
      s.toolCount > 0 ? el(`span.tool-badge${s.toolErrors ? '.tool-badge-err' : ''}`, mdIcon(s.toolErrors ? 'error' : 'build', 12), s.toolCount > 1 ? String(s.toolCount) : '') : null,
      f.idle ? el('span.idle-badge', mdIcon('cold', 12)) : null);
    const idxTip = [
      s.tools?.length ? fmt('toolsTip', { list: s.tools.join(', ') }) : '',
      s.toolErrors ? fmt('toolErrTip', { n: s.toolErrors }) : '',
      s.resultTokens ? `→ ${formatTokens(s.resultTokens)}` : '',
      s.thinkingTokens ? fmt('thinkingCell', { v: formatTokens(s.thinkingTokens) }) : '',
      f.idle ? fmt('idleTip', { gap: formatMs(gap) }) : '',
    ].filter(Boolean).join('\n');
    if (idxTip) attachTip(idxCell, idxTip);

    const row = el(`tr${f.slow ? '.row-slow' : ''}${f.errors ? '.row-err' : ''}${focusStep === String(s.stepIndex) ? '.row-focus' : ''}`,
      idxCell,
      el('td.col-model', { title: s.model || '' }, shortModel(s.model)),
      el('td.num', formatTokens(s.contextTokens ?? s.promptTokens)),
      cacheCell,
      el('td.num', formatTokens(s.outputTokens)),
      timeCell,
      el(`td.num${s.tpsEligible ? '' : '.muted'}${f.slow ? '.cell-dim-warn' : ''}`, tpsText),
      el('td.num.col-cost', formatUsd(s.estimatedCostUsd)),
    );
    tbody.appendChild(row);
  }

  const more = sorted.length > shown.length
    ? el('button.more-btn', { type: 'button', onclick: () => ctx.actions.setView('calls', { limit: view.limit + 200 }) },
      fmt('showMore', { n: sorted.length - shown.length }))
    : null;

  let tableOrEmpty;
  if (!steps.length) tableOrEmpty = el('div.empty.empty-sm', t('noSteps'));
  else if (!shown.length) tableOrEmpty = el('div.empty.empty-sm', t('noMatch'));
  else tableOrEmpty = el('div.table-wrap', el('table.data-table.calls-table', thead, tbody));

  const callsHeading = el('h3.card-title.has-tip', t('callsTitle'));
  attachTip(callsHeading, t('callsHint'));
  const growth = renderGrowth(data, ctx);
  mount(container,
    growth ? el('section.card',
      el('header.card-head', el('h3.card-title', t('growthTitle')),
        el('span.muted.small.num', `${formatTokens(data.context?.usedTokens || 0)} / ${formatTokens(data.context?.totalTokens || 0)}`)),
      growth) : null,
    el('section.card.card-flush',
      el('header.card-head', callsHeading, el('div.head-actions', el('span.badge.num', String(steps.length)), viewToggle(view, ctx))),
      toolbar,
      summary,
      tableOrEmpty,
      more,
    ));
}
