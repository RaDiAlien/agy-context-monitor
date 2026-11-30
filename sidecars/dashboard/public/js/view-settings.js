// Settings panel: display, context window override, in-chat hints, privacy, about.
import { t, fmt } from './i18n.js';
import { CURRENCY_CODES, defaultRate, el, formatCapacity, mount } from './format.js';
import { attachTip, mdIcon } from './charts.js';

function segmented(options, value, onPick) {
  return el('div.seg-control',
    ...options.map(([v, label]) => el(`button.seg-btn${value === v ? '.active' : ''}`, {
      type: 'button', onclick: () => onPick(v),
    }, label)));
}

function settingRow(label, control, hint = null) {
  const labelNode = el(`div.setting-label${hint ? '.has-tip' : ''}`, label);
  if (hint) attachTip(labelNode, hint);
  return el('div.setting',
    el('div.setting-text', labelNode),
    el('div.setting-control', control));
}

function toggle(on, onChange, label) {
  return el(`button.switch${on ? '.on' : ''}`, {
    type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label, onclick: () => onChange(!on),
  }, el('span.switch-knob'));
}

export function renderSettings(container, data, ctx) {
  const prefs = ctx.state.prefs || {};
  const set = (patch) => ctx.actions.updatePreference(patch);
  const model = data?.model || {};
  const presets = data?.capacityPresets || [];
  const activePreset = model.overridden ? model.preset : 'auto';

  const display = el('section.card',
    el('header.card-head', el('h3.card-title', t('setDisplay'))),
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

  const hints = el('section.card',
    el('header.card-head', el('h3.card-title', t('setHints'))),
    settingRow(t('pillToggle'), toggle(prefs.sessionStartPill !== false, (v) => set({ sessionStartPill: v }), t('pillToggle')), t('pillHint')),
    settingRow(t('alertToggle'), toggle(prefs.inlineContextAlert !== false, (v) => set({ inlineContextAlert: v }), t('alertToggle')), t('alertHint')),
  );

  const privacy = el('section.card',
    el('header.card-head', el('h3.card-title', t('setPrivacy'))),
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
    el('div.settings-grid', display, numbers, windowCard, hints, privacy, about));
}
