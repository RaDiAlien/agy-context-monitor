// Calls tab: filterable, sortable per-model-call table with turn separators and compaction rows.
import { t, fmt } from './i18n.js';
import { el, formatDuration, formatTokens, formatUsd, mount, shortModel } from './format.js';
import { attachTip } from './charts.js';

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

const FILTERS = ['all', 'tools', 'bust', 'slow', 'lowCache'];

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function classify(steps) {
  const eligible = steps.filter((s) => s.tpsEligible && s.tps !== null).map((s) => s.tps);
  const med = median(eligible);
  return (s) => ({
    tools: s.toolCount > 0,
    bust: Boolean(s.cacheBust),
    slow: med !== null && s.tpsEligible && s.tps !== null && s.tps < med * 0.6,
    lowCache: (s.promptTokens || 0) >= 20_000 && s.cacheHitRate < 50,
  });
}

function cellValue(step, key) {
  const v = step[key];
  if (key === 'tps') return step.tpsEligible && v !== null ? v : -1;
  if (key === 'elapsedSec') return v ?? -1;
  if (key === 'model') return step.model || '';
  return v ?? 0;
}

export function renderCalls(container, data, ctx) {
  const view = ctx.state.view.calls;
  const steps = data?.steps || [];
  if (!data) {
    mount(container, el('div.skeleton-stack', el('div.skeleton.sk-row'), el('div.skeleton.sk-card')));
    return;
  }
  const flags = classify(steps);
  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? steps.length : steps.filter((s) => flags(s)[f]).length]));
  const filtered = view.filter === 'all' ? steps : steps.filter((s) => flags(s)[view.filter]);

  const dir = view.sortDir === 'asc' ? 1 : -1;
  const sorted = [...filtered].sort((a, b) => {
    const va = cellValue(a, view.sortKey);
    const vb = cellValue(b, view.sortKey);
    if (typeof va === 'string') return va.localeCompare(vb) * dir || (a.stepIndex - b.stepIndex) * dir;
    return (va - vb) * dir || (a.stepIndex - b.stepIndex) * dir;
  });
  const naturalOrder = view.sortKey === 'stepIndex' && view.filter === 'all';
  const shown = sorted.slice(0, view.limit);

  // Toolbar
  const labels = t('filters');
  const toolbar = el('div.toolbar',
    el('div.chip-group', ...FILTERS.map((f) => el(`button.filter-chip${view.filter === f ? '.active' : ''}`, {
      type: 'button',
      disabled: f !== 'all' && counts[f] === 0,
      onclick: () => ctx.actions.setView('calls', { filter: f, limit: 120 }),
    }, labels[f], el('span.count', String(counts[f]))))),
  );

  const eligible = steps.filter((s) => s.tpsEligible && s.tps !== null);
  const med = median(eligible.map((s) => s.tps));
  const totalCost = steps.reduce((a, s) => a + (s.estimatedCostUsd || 0), 0);
  const summary = el('div.summary-line',
    el('span', fmt('callsCount', { n: steps.length })),
    med !== null ? el('span', fmt('medianTps', { v: med.toFixed(0) })) : null,
    el('span', `≈ ${formatUsd(totalCost)}`),
    data.sessionTotals?.cacheBustCount ? el('span.warn-text', fmt('bustCount', { n: data.sessionTotals.cacheBustCount })) : null,
  );

  // Header
  const thead = el('thead', el('tr', ...COLUMNS.map((col) => {
    const active = view.sortKey === col.key;
    const th = el(`th${col.num ? '.num' : ''}${col.cls ? `.${col.cls}` : ''}${active ? '.sorted' : ''}`, {
      scope: 'col',
      tabindex: 0,
      'aria-sort': active ? (view.sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
      onclick: () => ctx.actions.setView('calls', {
        sortKey: col.key,
        sortDir: active ? (view.sortDir === 'asc' ? 'desc' : 'asc') : (col.key === 'model' ? 'asc' : 'desc'),
      }),
    }, col.label ?? t(col.labelKey), active ? el('span.sort-arrow', view.sortDir === 'asc' ? '▲' : '▼') : null);
    return th;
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

  for (const s of shown) {
    if (naturalOrder) {
      while (cpIdx < checkpoints.length && checkpoints[cpIdx].stepIndex > s.stepIndex) {
        const cp = checkpoints[cpIdx++];
        tbody.appendChild(el('tr.row-checkpoint', el('td', { colspan: colSpan },
          `🗜 ${cp.manual ? t('manualCompact') : t('autoCompact')} · ${fmt('compactRow', { from: formatTokens(cp.triggerTokens), to: formatTokens(cp.summaryTokens) })}`)));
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
      `${hitLabel}${s.cacheBust ? ' ⚡' : ''}`);
    if (s.cacheBust) attachTip(cacheCell, bust[s.cacheBustReason] || s.cacheBustReason || '');
    const timeCell = el('td.num.col-time', s.elapsedSec !== null ? formatDuration(s.elapsedSec) : '--');
    attachTip(timeCell, sources[s.timingSource] || '');
    const row = el(`tr${f.slow ? '.row-slow' : ''}`,
      el('td.col-idx.mono', `#${s.stepIndex}`, s.toolCount > 0 ? el('span.tool-badge', `🔧${s.toolCount > 1 ? s.toolCount : ''}`) : null),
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

  mount(container,
    el('section.card.card-flush',
      el('header.card-head', el('h3.card-title', t('callsTitle')), el('span.badge.num', String(steps.length))),
      toolbar,
      summary,
      steps.length
        ? el('div.table-wrap', el('table.data-table.calls-table', thead, tbody))
        : el('div.empty.empty-sm', t('noSteps')),
      more,
      el('p.hint', t('callsHint')),
    ));
}
