// Export: Markdown summary (clipboard) and CSV downloads, with a manual-copy fallback when the
// host iframe blocks clipboard or downloads.
import { t, fmt } from './i18n.js';
import { displayModel, el, formatTokens, formatUsd } from './format.js';

function csvEscape(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n') + '\n';
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function buildMarkdown(state) {
  const m = state.metrics;
  const lines = [`# AGY Context Monitor · ${new Date().toLocaleString()}`, ''];
  if (m?.conversationId) {
    const ctx = m.context || {};
    const totals = m.sessionTotals || {};
    const label = m.title ? `${m.title} (\`${m.conversationId.slice(0, 8)}\`)` : `\`${m.conversationId.slice(0, 8)}\``;
    lines.push(`## ${t('mdConversation')} ${label}`, '',
      `| ${t('mdField')} | ${t('mdValue')} |`, '|---|---|',
      `| ${t('mdModel')} | ${displayModel(m.model?.name)} |`,
      `| ${t('mdContext')} | ${formatTokens(ctx.usedTokens)} / ${formatTokens(ctx.totalTokens)} (${ctx.usedPercent}%) |`,
      `| ${t('stepCache')} | ${ctx.cacheHitRate}% |`,
      `| ${t('mdSessionCache')} | ${totals.cacheHitRate}% |`,
      `| ${t('mdCalls')} | ${totals.plannerSteps} |`,
      `| ${t('freshInOut')} | ${formatTokens((totals.uncachedInputTokens || 0) + (totals.outputTokens || 0))} |`,
      `| ${t('output')} | ${formatTokens(totals.outputTokens)} |`,
      `| ${t('estCost')} | ${formatUsd(totals.cost?.estimatedCostUsd)} |`,
      `| tok/s | ${m.tps?.recentTps ?? '--'} |`,
      `| ${t('compactions')} | ${m.compaction?.count || 0} |`, '');
    const comp = m.composition?.items?.filter((i) => i.tokens > 0) || [];
    if (comp.length) {
      lines.push(`### ${t('composition')} (${t('estimated')})`, '');
      for (const it of comp.sort((a, b) => b.tokens - a.tokens)) {
        lines.push(`- ${t('cat')[it.key] || it.key}: ${formatTokens(it.tokens)} (${it.percent}%)`);
      }
      lines.push('');
    }
  }
  const range = state.history?.range;
  if (range) {
    const tot = range.totals;
    lines.push(`## ${t('mdUsage')} · ${t('ranges')[range.days]}`, '',
      `- ${t('freshInOut')}: ${formatTokens(tot.freshTokens)}`,
      `- ${t('cacheRead')}: ${formatTokens(tot.cacheReadTokens)} (${tot.cacheHitRate}%)`,
      `- ${t('estCost')}: ${formatUsd(tot.estimatedCostUsd)} (${fmt('savedShort', { usd: formatUsd(tot.cacheSavedUsd) })})`, '',
      `| ${t('colModel')} | ${t('mdCalls')} | ${t('freshInOut')} | ${t('colCost')} |`, '|---|---:|---:|---:|',
      ...range.byModel.slice(0, 12).map((r) => `| ${displayModel(r.model)} | ${r.steps} | ${formatTokens(r.freshTokens)} | ${formatUsd(r.estimatedCostUsd)} |`), '');
  }
  lines.push(`> ${t('mdFootnote')}`);
  return lines.join('\n');
}

function callsCsv(state) {
  const steps = state.metrics?.steps || [];
  return toCsv(
    ['step', 'turn', 'created_at', 'model', 'context_tokens', 'uncached_input', 'cache_read', 'output', 'cache_hit_pct', 'cache_bust', 'tools', 'elapsed_sec', 'tps', 'est_cost_usd'],
    steps.map((s) => [s.stepIndex, s.turnIndex, s.createdAt, s.model, s.contextTokens, s.uncachedInputTokens, s.cacheReadTokens, s.outputTokens,
      s.cacheHitRate, s.cacheBust ? s.cacheBustReason : '', s.toolCount, s.elapsedSec, s.tpsEligible ? s.tps : '', s.estimatedCostUsd]),
  );
}

function usageCsv(state) {
  const range = state.history?.range;
  if (!range) return '';
  return toCsv(
    [range.granularity === 'hour' ? 'hour_utc8' : 'date_utc8', 'calls', 'uncached_input', 'output', 'cache_read', 'fresh_in_out', 'est_cost_usd', 'cache_saved_usd'],
    range.series.map((d) => [d.key, d.steps, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.freshTokens, d.estimatedCostUsd, d.cacheSavedUsd]),
  );
}

function showManualCopy(body, text) {
  const area = el('textarea.export-text', { readonly: true, spellcheck: 'false' });
  area.value = text;
  body.replaceChildren(el('p.hint', t('manualCopy')), area);
  area.focus();
  area.select();
}

async function copyText(text, body, status) {
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = `✓ ${t('copied')}`;
  } catch {
    showManualCopy(body, text);
  }
}

function download(filename, text, body, status) {
  try {
    const blob = new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    status.textContent = `✓ ${fmt('downloaded', { name: filename })}`;
  } catch {
    showManualCopy(body, text);
  }
}

export async function openExport({ state, getJson }) {
  document.querySelector('.modal-backdrop')?.remove();
  if (!state.history || state.history.range?.days !== state.historyRange) {
    const data = await getJson(`/api/history?range=${state.historyRange}`);
    if (data) state.history = data;
  }
  const status = el('div.export-status', { role: 'status' });
  const body = el('div.modal-body');
  const close = () => backdrop.remove();
  const option = (icon, title, desc, run) => el('button.export-option', { type: 'button', onclick: run },
    el('span.export-icon', icon), el('span.export-text-wrap', el('strong', title), el('span.muted.small', desc)));
  body.append(
    option('📋', t('exportMd'), t('exportMdDesc'), () => copyText(buildMarkdown(state), body, status)),
    option('🧾', t('exportCalls'), fmt('exportCallsDesc', { n: state.metrics?.steps?.length || 0 }),
      () => download(`agy-calls-${(state.metrics?.conversationId || 'none').slice(0, 8)}-${stamp()}.csv`, callsCsv(state), body, status)),
    option('📊', t('exportUsage'), fmt('exportUsageDesc', { range: t('ranges')[state.historyRange] }),
      () => download(`agy-usage-${state.historyRange}d-${stamp()}.csv`, usageCsv(state), body, status)),
  );
  const backdrop = el('div.modal-backdrop', { onclick: (e) => { if (e.target === backdrop) close(); } },
    el('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('export') },
      el('header.modal-head', el('h3', t('export')), el('button.icon-btn', { type: 'button', 'aria-label': t('close'), onclick: close }, '✕')),
      body,
      status,
    ));
  document.body.appendChild(backdrop);
  backdrop.querySelector('.export-option')?.focus();
}
