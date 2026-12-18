// Settings panel: display, currency, window override, data sources, health check, alerts, budget, privacy, about.
import { t, fmt } from './i18n.js';
import { CURRENCY_CODES, defaultRate, el, formatCapacity, formatRelative, mount } from './format.js';
import { attachTip, mdIcon } from './charts.js';

const SURFACES = ['desktop', 'ide', 'cli'];
const TIER_PRESETS = [
  ['default', [70, 85, 95]],
  ['early', [60, 75, 90]],
  ['late', [80, 90, 95]],
];

function segmented(options, value, onPick) {
  return el('div.seg-control',
    ...options.map(([v, label]) => el(`button.seg-btn${value === v ? '.active' : ''}`, {
      type: 'button', onclick: () => onPick(v),
    }, label)));
}

function settingRow(label, control, hint = null, sub = null) {
  const labelNode = el(`div.setting-label${hint ? '.has-tip' : ''}`, label);
  if (hint) attachTip(labelNode, hint);
  return el('div.setting',
    el('div.setting-text', labelNode, sub ? el('div.setting-hint', sub) : null),
    el('div.setting-control', control));
}

function toggle(on, onChange, label) {
  return el(`button.switch${on ? '.on' : ''}`, {
    type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label, onclick: () => onChange(!on),
  }, el('span.switch-knob'));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function renderSourcesCard(prefs, ctx, set) {
  const enabled = prefs.enabledSurfaces || { desktop: true, ide: true, cli: true };
  const sourceList = ctx.state.health?.sources?.length ? ctx.state.health.sources : (ctx.state.sources || []);
  const bySurface = Object.fromEntries(sourceList.map((s) => [s.surface, s]));
  const names = t('surfaceNames');

  const headTitle = el('h3.card-title.has-tip', t('setSources'));
  attachTip(headTitle, t('setSourcesHint'));

  return el('section.card',
    el('header.card-head', headTitle),
    ...SURFACES.map((surf) => {
      const info = bySurface[surf];
      const on = enabled[surf] !== false;
      let statusText = t('sourceNotFound');
      if (info?.detected) {
        statusText = on
          ? fmt('sourceDetected', { n: info.totalConversations ?? 0 })
          : fmt('sourceExcluded', { n: info.excludedConversations ?? info.totalConversations ?? 0 });
      }
      return settingRow(
        names[surf] || surf.toUpperCase(),
        toggle(on, (next) => set({ enabledSurfaces: { [surf]: next } }), names[surf] || surf),
        null,
        statusText,
      );
    }),
  );
}

function renderHealthCard(ctx) {
  const health = ctx.state.health;
  const statusLabels = t('healthStatus');
  const overall = health?.overall || 'healthy';

  const header = el('header.card-head',
    el('h3.card-title', t('setHealth')),
    el('div.head-actions',
      health ? el(`span.health-badge.health-${overall}`,
        mdIcon(overall === 'healthy' ? 'check' : 'warning', 13),
        statusLabels[overall] || overall) : null,
      el('button.mini-btn', { type: 'button', onclick: () => ctx.actions.refreshHealth() }, mdIcon('refresh', 14), t('healthRefresh')),
    ),
  );

  if (!health) {
    return el('section.card', header, el('div.muted.small', t('healthLoading')));
  }

  const sources = health.sources || [];
  const included = sources.reduce((a, s) => a + (s.includedConversations || 0), 0);
  const excluded = health.omitted?.excludedSessions || 0;
  const unreadable = health.omitted?.unreadableTranscripts || 0;
  const shortNames = t('surfaceShort');
  const sourceDetail = sources
    .map((s) => `${shortNames[s.surface] || s.surface} ${s.detected ? `${s.includedConversations}/${s.totalConversations}` : '—'}`)
    .join(' · ');

  const hooks = health.hooks || {};
  let permsText = t('healthPermsOk');
  if (hooks.insecurePermissionFiles > 0) {
    permsText = fmt('healthPermsWarn', { n: hooks.insecurePermissionFiles });
  } else if (hooks.migratedPermissionFiles > 0) {
    permsText = fmt('healthPermsMigrated', { n: hooks.migratedPermissionFiles });
  }
  const hooksSummary = hooks.postInstallCoveragePercent !== null && hooks.postInstallCoveragePercent !== undefined
    ? fmt('healthHooksPostVal', {
      postCovered: hooks.postInstallCoveredConversations ?? 0,
      postTotal: hooks.postInstallUserConversations ?? 0,
      postPct: hooks.postInstallCoveragePercent,
      covered: hooks.coveredUserConversations ?? 0,
      total: hooks.totalUserConversations ?? 0,
    })
    : fmt('healthHooksVal', {
      covered: hooks.coveredUserConversations ?? 0,
      total: hooks.totalUserConversations ?? 0,
      pct: hooks.coveragePercent ?? 0,
      files: hooks.timingFiles ?? 0,
    });

  const ma = health.modelAttribution || {};
  const explicitPct = ma.totalSteps > 0 ? Number(((ma.explicitSteps / ma.totalSteps) * 100).toFixed(1)) : 100;
  const cache = health.cache || {};
  const cacheStatusText = t('healthCacheStatus')[cache.status] || cache.status || '';

  const row = (label, value, tip, stateClass = '') => {
    const node = el(`div.health-row${tip ? '.has-tip' : ''}${stateClass ? `.${stateClass}` : ''}`,
      el('span.health-label', label),
      el('span.health-val.num', value),
    );
    if (tip) attachTip(node, tip);
    return node;
  };

  const rows = el('div.health-list',
    row(
      t('healthRowCoverage'),
      fmt('healthCoverageVal', { included, excluded }),
      fmt('healthCoverageTip', { detail: sourceDetail, unreadable }),
      unreadable > 0 ? 'health-warn' : '',
    ),
    row(
      t('healthRowHooks'),
      hooksSummary,
      fmt('healthHooksTip', {
        last: hooks.latestEventAtMs ? formatRelative(hooks.latestEventAtMs) : t('healthHooksNoEvents'),
        perms: permsText,
      }),
      hooks.status === 'healthy' ? '' : 'health-warn',
    ),
    row(
      t('healthRowModels'),
      fmt('healthModelsVal', { explicit: explicitPct, inferred: ma.inferredPercent ?? 0, unknown: ma.unknownPercent ?? 0 }),
      fmt('healthModelsTip', {
        steps: ma.totalSteps ?? 0,
        models: ma.calibrationModels ?? 0,
        sync: ma.calibrationSynced ? t('healthSyncOn') : t('healthSyncOff'),
      }),
      !ma.calibrationSynced && (cache.cachedEntries || 0) > 0 ? 'health-warn' : '',
    ),
    row(
      t('healthRowCache'),
      fmt('healthCacheVal', {
        ver: cache.version ?? 9,
        status: cacheStatusText,
        entries: cache.cachedEntries ?? 0,
        ledger: cache.ledgerEntries ?? 0,
      }),
      fmt('healthCacheTip', { size: formatBytes(cache.sizeBytes) }),
      cache.writeFailed || cache.status === 'corrupt' ? 'health-warn' : '',
    ),
  );

  const issueDict = t('healthIssues');
  const issuesNode = (health.issues || []).length
    ? el('div.health-issues',
      ...health.issues.map((iss) => {
        const template = issueDict[iss.code] || iss.code;
        const text = String(template).replace(/\{(\w+)\}/g, (_, k) => (iss.params?.[k] ?? ''));
        return el(`div.health-issue.sev-${iss.severity || 'info'}`,
          mdIcon(iss.severity === 'warn' ? 'warning' : 'bolt', 13),
          el('span', text));
      }))
    : el('div.health-ok-note', mdIcon('check', 13), el('span', t('healthAllGood')));

  return el('section.card', header, rows, issuesNode);
}

function renderBudgetCard(prefs, set) {
  const b = prefs.dailyBudget || { enabled: false, metric: 'cost', limit: 20, warnPercent: 80 };
  const metricLabels = t('budgetMetrics');
  const limitInput = el('input.rate-input', {
    id: 'budget-limit-input',
    type: 'number',
    min: b.metric === 'freshTokens' ? '1000' : '0.5',
    step: b.metric === 'freshTokens' ? '100000' : '1',
    inputmode: 'decimal',
    value: b.limit,
    disabled: !b.enabled,
    onchange: (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v > 0) set({ dailyBudget: { limit: v } });
    },
  });
  const warnInput = el('input.rate-input.warn-input', {
    id: 'budget-warn-input',
    type: 'number',
    min: '50',
    max: '99',
    step: '5',
    value: b.warnPercent ?? 80,
    disabled: !b.enabled,
    onchange: (e) => {
      const v = Math.round(Number(e.target.value));
      if (Number.isFinite(v) && v >= 50 && v <= 99) set({ dailyBudget: { warnPercent: v } });
    },
  });
  return el('section.card',
    el('header.card-head', el('h3.card-title', t('setBudget'))),
    settingRow(t('budgetToggle'), toggle(b.enabled === true, (v) => set({ dailyBudget: { enabled: v } }), t('budgetToggle')), t('budgetHint')),
    settingRow(t('budgetMetric'), segmented([['cost', metricLabels.cost], ['freshTokens', metricLabels.freshTokens]], b.metric, (v) => {
      const defaultLim = v === 'freshTokens' ? 5_000_000 : 20;
      set({ dailyBudget: { metric: v, limit: defaultLim } });
    })),
    settingRow(t('budgetLimit'), limitInput),
    settingRow(t('budgetWarn'), warnInput),
  );
}

export function renderSettings(container, data, ctx) {
  const prefs = ctx.state.prefs || {};
  const set = (patch) => ctx.actions.updatePreference(patch);
  const model = data?.model || {};
  const presets = data?.capacityPresets || [];
  const activePreset = model.overridden ? model.preset : 'auto';

  const uiStyles = t('uiStyles');
  const display = el('section.card',
    el('header.card-head', el('h3.card-title', t('setDisplay'))),
    settingRow(t('setUiStyle'), segmented([['paper', uiStyles.paper], ['classic', uiStyles.classic]], prefs.uiStyle === 'classic' ? 'classic' : 'paper', (v) => set({ uiStyle: v })), t('setUiStyleHint')),
    settingRow(t('setLanguage'), segmented([['zh-CN', '中文'], ['en', 'English']], prefs.locale, (v) => set({ locale: v }))),
    settingRow(t('setTheme'), segmented([['auto', t('themeAuto')], ['light', t('themeLight')], ['dark', t('themeDark')]], prefs.theme || 'auto', (v) => set({ theme: v })), t('setThemeHint')),
    settingRow(t('setFontFamily'), segmented(Object.entries(t('fontFamilies')), prefs.fontFamily || 'auto', (v) => set({ fontFamily: v })), t('setFontFamilyHint')),
    settingRow(t('setFont'), segmented([['sm', t('fontSm')], ['md', t('fontMd')], ['lg', t('fontLg')]], prefs.fontScale || 'md', (v) => set({ fontScale: v }))),
    settingRow(t('setChartScale'), segmented([['linear', t('scaleLinear')], ['log', t('scaleLog')]], prefs.chartScale || 'linear', (v) => set({ chartScale: v })), t('setChartScaleHint')),
  );

  const currency = prefs.currency || 'USD';
  const rateInput = el('input.rate-input', {
    id: 'rate-input',
    type: 'number',
    min: '0.0001',
    step: 'any',
    inputmode: 'decimal',
    placeholder: String(defaultRate(currency)),
    value: prefs.usdRate ?? '',
    disabled: currency === 'USD',
    onchange: (e) => {
      const v = Number(e.target.value);
      set({ usdRate: e.target.value === '' ? null : (Number.isFinite(v) && v > 0 ? v : null) });
    },
  });
  const currencySelect = el('select.setting-select', {
    'aria-label': t('setCurrency'),
    onchange: (e) => set({ currency: e.target.value, usdRate: null }),
  }, ...CURRENCY_CODES.map((code) => el('option', { value: code, selected: code === currency }, code)));
  const numbers = el('section.card',
    el('header.card-head', el('h3.card-title', t('setNumbers'))),
    settingRow(t('setCurrency'), currencySelect, t('setCurrencyHint')),
    currency !== 'USD'
      ? settingRow(t('setRate'), el('div.rate-row', rateInput,
        prefs.usdRate !== null && prefs.usdRate !== undefined
          ? el('button.mini-btn', { type: 'button', onclick: () => set({ usdRate: null }) }, t('rateReset'))
          : null), fmt('setRateHint', { rate: defaultRate(currency) }))
      : null,
    settingRow(t('setNumberStyle'), segmented(Object.entries(t('numberStyles')), prefs.numberStyle || 'auto', (v) => set({ numberStyle: v }))),
  );

  const windowTitle = el('h3.card-title.has-tip', t('setWindow'));
  attachTip(windowTitle, model.key && model.key !== 'unknown'
    ? fmt('windowNote', { model: model.matchedRule || model.name || '' })
    : t('windowNoteUnknown'));
  const windowCard = el('section.card',
    el('header.card-head', windowTitle, el('span.muted.small', `${model.overridden ? t('windowManual') : t('windowAuto')} · ${formatCapacity(model.capacityTokens || 0)}`)),
    el('div.preset-pills', ...presets.map((p) => el(`button.preset-pill${p.id === activePreset ? '.active' : ''}`, {
      type: 'button',
      onclick: () => set({ capacityOverride: { modelKey: model.key || 'unknown', preset: p.id } }),
    }, p.id === 'auto' ? t('autoPreset') : p.label))),
  );

  const sourcesCard = renderSourcesCard(prefs, ctx, set);
  const healthCard = renderHealthCard(ctx);
  const budgetCard = renderBudgetCard(prefs, set);

  const activeTiers = Array.isArray(prefs.alertThresholds) ? prefs.alertThresholds : [70, 85, 95];
  const tiersStr = activeTiers.join(', ');
  const tierPresetLabels = t('alertTierPresets');
  const tierInput = el('input.rate-input.tier-input', {
    id: 'alert-tiers-input',
    type: 'text',
    value: tiersStr,
    disabled: prefs.inlineContextAlert === false,
    placeholder: '70, 85, 95',
    onchange: (e) => {
      const parsed = String(e.target.value || '')
        .split(/[,，\s/]+/)
        .map((s) => Math.round(Number(s)))
        .filter((n) => Number.isFinite(n) && n >= 30 && n <= 99);
      if (parsed.length > 0) set({ alertThresholds: parsed });
    },
  });
  const tierControls = el('div.tier-control-wrap',
    el('div.preset-pills',
      ...TIER_PRESETS.map(([id, vals]) => {
        const active = vals.join(',') === activeTiers.join(',');
        return el(`button.preset-pill${active ? '.active' : ''}`, {
          type: 'button',
          disabled: prefs.inlineContextAlert === false,
          onclick: () => set({ alertThresholds: vals }),
        }, tierPresetLabels[id] || vals.join(' / '));
      })),
    tierInput);

  const hints = el('section.card',
    el('header.card-head', el('h3.card-title', t('setHints'))),
    settingRow(t('pillToggle'), toggle(prefs.sessionStartPill !== false, (v) => set({ sessionStartPill: v }), t('pillToggle')), t('pillHint')),
    settingRow(t('alertToggle'), toggle(prefs.inlineContextAlert !== false, (v) => set({ inlineContextAlert: v }), t('alertToggle')), t('alertHint')),
    settingRow(t('alertTiersLabel'), tierControls, t('alertTiersHint')),
  );

  const privacy = el('section.card',
    el('header.card-head', el('h3.card-title', t('setPrivacy'))),
    settingRow(t('privacyModeToggle'), toggle(prefs.privacyMode === true, (v) => set({ privacyMode: v }), t('privacyModeToggle')), t('privacyModeHint')),
    settingRow(t('titlesToggle'), toggle(prefs.showConversationTitles === true, (v) => set({ showConversationTitles: v }), t('titlesToggle')), t('titlesPrivacyNote')),
    settingRow(t('ledgerToggle'), toggle(prefs.keepLedger !== false, (v) => set({ keepLedger: v }), t('ledgerToggle')), t('ledgerHint')),
  );

  const aboutTip = `${t('aboutText')}\n${ctx.state.isFull ? t('fullModeOn') : t('fullModeHint')}`;
  const aboutTitle = el('h3.card-title.has-tip', t('setAbout'));
  attachTip(aboutTitle, aboutTip);
  const aboutRow = el('div.about.has-tip',
    el('strong', 'AGY Context Monitor'), data?.appVersion ? el('span.muted', ` v${data.appVersion}`) : null);
  attachTip(aboutRow, aboutTip);
  const about = el('section.card',
    el('header.card-head', aboutTitle),
    aboutRow,
  );

  mount(container,
    el('div.settings-head',
      el('button.mini-btn.mini-btn-text', { type: 'button', onclick: () => document.getElementById('btn-settings').click() }, mdIcon('back', 16), t('back')),
      el('h2.settings-title', t('settings'))),
    el('div.settings-grid', display, numbers, windowCard, sourcesCard, healthCard, hints, budgetCard, privacy, about));
}
