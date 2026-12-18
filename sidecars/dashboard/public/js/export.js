// Export: Markdown summary (clipboard) and CSV downloads, with a manual-copy fallback when the
// host iframe blocks clipboard or downloads.
import { t, fmt } from './i18n.js';
import { displayModel, el, formatTokens, formatUsd } from './format.js';
import { attachTip, mdIcon } from './charts.js';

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
    ['step', 'turn', 'created_at', 'model', 'context_tokens', 'uncached_input', 'cache_read', 'output', 'cache_hit_pct', 'cache_bust', 'tools',
      'tool_names', 'tool_errors', 'result_tokens_est', 'thinking_tokens_est', 'elapsed_sec', 'tps', 'est_cost_usd'],
    steps.map((s) => [s.stepIndex, s.turnIndex, s.createdAt, s.model, s.contextTokens, s.uncachedInputTokens, s.cacheReadTokens, s.outputTokens,
      s.cacheHitRate, s.cacheBust ? s.cacheBustReason : '', s.toolCount, (s.tools || []).join(' '), s.toolErrors || 0, s.resultTokens || 0,
      s.thinkingTokens || 0, s.elapsedSec, s.tpsEligible ? s.tps : '', s.estimatedCostUsd]),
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

function download(filename, text, body, status, type = 'text/csv;charset=utf-8') {
  try {
    const blob = new Blob(['\ufeff', text], { type });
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

function modalShell(title, body, status, titleTip = null) {
  const close = () => backdrop.remove();
  const heading = el(`h3${titleTip ? '.has-tip' : ''}`, title);
  if (titleTip) attachTip(heading, titleTip);
  const backdrop = el('div.modal-backdrop', { onclick: (e) => { if (e.target === backdrop) close(); } },
    el('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      el('header.modal-head', heading, el('button.icon-btn', { type: 'button', 'aria-label': t('close'), onclick: close }, mdIcon('close', 18))),
      body,
      status,
    ));
  document.body.appendChild(backdrop);
  return backdrop;
}

/**
 * Handoff brief: generated on demand by the sidecar, auto-redacted by default.
 * Default GET receives NO raw secrets; unchecking an item requests selective restoration
 * via authenticated `POST /api/handoff` (blocked while Privacy Mode is enabled).
 */
export async function openHandoff({ state, getJson, postJson }) {
  document.querySelector('.modal-backdrop')?.remove();
  const convId = state.metrics?.conversationId;
  const status = el('div.export-status', { role: 'status' });
  const body = el('div.modal-body', el('p.hint', t('handoffLoading')));
  const backdrop = modalShell(t('handoffModal'), body, status, t('handoffNote'));
  backdrop.querySelector('.modal')?.classList.add('modal-wide');
  if (!convId) {
    body.replaceChildren(el('p.hint', t('handoffFailed')));
    return;
  }
  const data = await getJson(`/api/handoff?conversationId=${encodeURIComponent(convId)}`);
  if (!data?.markdown) {
    body.replaceChildren(el('p.hint', t('handoffFailed')));
    return;
  }

  let baseRedactedMarkdown = data.markdown;
  let currentRevision = data.revision || null;
  const privacyLocked = Boolean(data.privacyLocked);
  let items = Array.isArray(data.redaction?.items) ? data.redaction.items : [];
  const disabledIds = new Set();
  let expanded = false;
  let requestSeq = 0;

  const area = el('textarea.export-text.handoff-area', { readonly: true, spellcheck: 'false' });
  area.value = baseRedactedMarkdown;

  const redactBox = el('div.redact-box');
  const catLabels = t('redactionCat');
  const categories = ['secret', 'command', 'path'];

  const renderRedactionBar = () => {
    if (!items.length) {
      redactBox.className = 'redact-box redact-clean';
      redactBox.replaceChildren(
        el('div.redact-head',
          el('span.redact-title', mdIcon('check', 15), t('redactionNone'))),
      );
      return;
    }

    let activeOccurrences = 0;
    const totalOccurrences = items.reduce((a, it) => a + (it.count || 1), 0);
    for (const it of items) {
      if (!disabledIds.has(it.id)) activeOccurrences += (it.count || 1);
    }

    const head = el('div.redact-head',
      el('span.redact-title.has-tip', mdIcon('shield', 15), fmt('redactionSummary', { active: activeOccurrences, total: totalOccurrences })),
      privacyLocked
        ? el('span.redact-locked', mdIcon('eyeOff', 13), t('privacyMode'))
        : el('div.redact-controls',
          expanded ? el('button.mini-btn.mini-btn-text', {
            type: 'button',
            onclick: () => {
              if (disabledIds.size === 0) items.forEach((it) => disabledIds.add(it.id));
              else disabledIds.clear();
              syncPreview();
            },
          }, disabledIds.size === 0 ? t('redactionAllOff') : t('redactionAllOn')) : null,
          el('button.mini-btn', {
            type: 'button',
            onclick: () => { expanded = !expanded; renderRedactionBar(); },
          }, expanded ? t('redactionCollapse') : t('redactionExpand')),
        ),
    );
    attachTip(head.firstChild, privacyLocked ? t('handoffPrivacyLocked') : t('redactionHint'));

    if (privacyLocked) {
      redactBox.className = 'redact-box';
      redactBox.replaceChildren(head, el('div.muted.small', t('handoffPrivacyLocked')));
      return;
    }

    const catChips = categories
      .map((cat) => {
        const catItems = items.filter((it) => it.category === cat);
        if (!catItems.length) return null;
        const activeInCat = catItems.filter((it) => !disabledIds.has(it.id)).length;
        const allOn = activeInCat === catItems.length;
        const count = catItems.reduce((a, it) => a + (it.count || 1), 0);
        return el(`button.filter-chip.filter-chip-sm${activeInCat > 0 ? '.active' : ''}`, {
          type: 'button',
          onclick: () => {
            for (const it of catItems) {
              if (allOn) disabledIds.add(it.id);
              else disabledIds.delete(it.id);
            }
            syncPreview();
          },
        }, catLabels[cat] || cat, el('span.count', String(count)));
      })
      .filter(Boolean);

    const listNode = expanded
      ? el('div.redact-list',
        ...items.map((it) => {
          const checked = !disabledIds.has(it.id);
          return el(`label.redact-item${checked ? '' : '.restored'}`,
            el('input', {
              type: 'checkbox',
              checked,
              onchange: (e) => {
                if (e.target.checked) disabledIds.delete(it.id);
                else disabledIds.add(it.id);
                syncPreview();
              },
            }),
            el(`span.redact-cat.cat-${it.category}`, catLabels[it.category] || it.category),
            el('span.redact-preview.mono', it.preview),
            el('span.redact-arrow', '→'),
            el('span.redact-repl.mono', it.replacement),
            it.count > 1 ? el('span.muted.small.num', `×${it.count}`) : null,
          );
        }),
      )
      : null;

    redactBox.className = 'redact-box';
    redactBox.replaceChildren(
      head,
      catChips.length ? el('div.chip-group', ...catChips) : null,
      listNode,
    );
  };

  const syncPreview = async () => {
    // Always advance sequence BEFORE returning early so late responses can NEVER overwrite a re-redacted preview.
    const seq = ++requestSeq;
    renderRedactionBar();
    if (disabledIds.size === 0 || !postJson) {
      area.value = baseRedactedMarkdown;
      status.textContent = '';
      return;
    }
    status.textContent = t('handoffRestoring');
    const updated = await postJson('/api/handoff', {
      conversationId: convId,
      revision: currentRevision,
      restoreIds: [...disabledIds],
    });
    if (seq !== requestSeq || disabledIds.size === 0) return;
    if (updated?.error === 'handoff_stale') {
      // Conversation changed since the modal opened; reload fresh redacted brief and reset selections.
      const fresh = await getJson(`/api/handoff?conversationId=${encodeURIComponent(convId)}`);
      if (seq !== requestSeq) return;
      if (fresh?.markdown) {
        baseRedactedMarkdown = fresh.markdown;
        currentRevision = fresh.revision || null;
        items = Array.isArray(fresh.redaction?.items) ? fresh.redaction.items : [];
        disabledIds.clear();
        area.value = baseRedactedMarkdown;
        renderRedactionBar();
        status.textContent = t('handoffStaleReloaded');
      }
      return;
    }
    if (updated?.markdown) {
      area.value = updated.markdown;
      status.textContent = '';
    } else {
      status.textContent = t('handoffFailed');
    }
  };

  renderRedactionBar();

  const name = `handoff-${convId.slice(0, 8)}-${stamp()}.md`;
  body.replaceChildren(
    redactBox,
    area,
    el('div.modal-actions',
      el('button.btn', { type: 'button', onclick: () => download(name, area.value, body, status, 'text/markdown;charset=utf-8') }, mdIcon('download', 15), t('handoffDownload')),
      el('button.btn.btn-primary', { type: 'button', onclick: () => copyText(area.value, body, status) }, mdIcon('copy', 15), t('handoffCopy'))),
  );
}

export async function openExport({ state, getJson, onHandoff }) {
  document.querySelector('.modal-backdrop')?.remove();
  const offset = state.historyOffset || 0;
  if (!state.history || state.history.range?.days !== state.historyRange || (state.history.range?.offset || 0) !== offset) {
    const data = await getJson(`/api/history?range=${state.historyRange}&offset=${offset}`);
    if (data) state.history = data;
  }
  const status = el('div.export-status', { role: 'status' });
  const body = el('div.modal-body');
  const close = () => backdrop.remove();
  const option = (iconName, title, desc, run) => el('button.export-option', { type: 'button', onclick: run },
    el('span.export-icon', mdIcon(iconName, 18)), el('span.export-text-wrap', el('strong', title), el('span.muted.small', desc)));
  if (state.metrics?.conversationId && onHandoff) {
    body.append(option('open', t('exportHandoff'), t('exportHandoffDesc'), () => onHandoff()));
  }
  body.append(
    option('copy', t('exportMd'), t('exportMdDesc'), () => copyText(buildMarkdown(state), body, status)),
    option('table', t('exportCalls'), fmt('exportCallsDesc', { n: state.metrics?.steps?.length || 0 }),
      () => download(`agy-calls-${(state.metrics?.conversationId || 'none').slice(0, 8)}-${stamp()}.csv`, callsCsv(state), body, status)),
    option('chart', t('exportUsage'), fmt('exportUsageDesc', { range: t('ranges')[state.historyRange] }),
      () => download(`agy-usage-${state.historyRange}d-${stamp()}.csv`, usageCsv(state), body, status)),
  );
  const backdrop = el('div.modal-backdrop', { onclick: (e) => { if (e.target === backdrop) close(); } },
    el('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('export') },
      el('header.modal-head', el('h3', t('export')), el('button.icon-btn', { type: 'button', 'aria-label': t('close'), onclick: close }, mdIcon('close', 18))),
      body,
      status,
    ));
  document.body.appendChild(backdrop);
  backdrop.querySelector('.export-option')?.focus();
}
