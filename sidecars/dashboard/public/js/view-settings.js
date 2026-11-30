// Settings panel: display, context window override, in-chat hints, privacy, about.
import { t, fmt } from './i18n.js';
import { el, formatTokens, mount } from './format.js';

function segmented(options, value, onPick) {
  return el('div.seg-control',
    ...options.map(([v, label]) => el(`button.seg-btn${value === v ? '.active' : ''}`, {
      type: 'button', onclick: () => onPick(v),
    }, label)));
}

function settingRow(label, control, hint = null) {
  return el('div.setting',
    el('div.setting-text', el('div.setting-label', label), hint ? el('div.setting-hint', hint) : null),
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
    settingRow(t('setFont'), segmented([['sm', t('fontSm')], ['md', t('fontMd')], ['lg', t('fontLg')]], prefs.fontScale || 'md', (v) => set({ fontScale: v }))),
    settingRow(t('setChartScale'), segmented([['linear', t('scaleLinear')], ['log', t('scaleLog')]], prefs.chartScale || 'linear', (v) => set({ chartScale: v })), t('setChartScaleHint')),
  );

  const windowCard = el('section.card',
    el('header.card-head', el('h3.card-title', t('setWindow')), el('span.muted.small', `${model.overridden ? t('windowManual') : t('windowAuto')} · ${formatTokens(model.capacityTokens || 0)}`)),
    el('div.preset-pills', ...presets.map((p) => el(`button.preset-pill${p.id === activePreset ? '.active' : ''}`, {
      type: 'button',
      onclick: () => set({ capacityOverride: { modelKey: model.key || 'unknown', preset: p.id } }),
    }, p.id === 'auto' ? t('autoPreset') : p.label))),
    el('p.hint', model.key && model.key !== 'unknown'
      ? fmt('windowNote', { model: model.matchedRule || model.name || '' })
      : t('windowNoteUnknown')),
  );

  const hints = el('section.card',
    el('header.card-head', el('h3.card-title', t('setHints'))),
    settingRow(t('pillToggle'), toggle(prefs.sessionStartPill !== false, (v) => set({ sessionStartPill: v }), t('pillToggle')), t('pillHint')),
    settingRow(t('alertToggle'), toggle(prefs.inlineContextAlert !== false, (v) => set({ inlineContextAlert: v }), t('alertToggle')), t('alertHint')),
  );

  const privacy = el('section.card',
    el('header.card-head', el('h3.card-title', t('setPrivacy'))),
    settingRow(t('titlesToggle'), toggle(prefs.showConversationTitles === true, (v) => set({ showConversationTitles: v }), t('titlesToggle')), t('titlesPrivacyNote')),
  );

  const about = el('section.card',
    el('header.card-head', el('h3.card-title', t('setAbout'))),
    el('div.about',
      el('div', el('strong', 'AGY Context Monitor'), data?.appVersion ? el('span.muted', ` v${data.appVersion}`) : null),
      el('p.hint', t('aboutText')),
      el('p.hint', ctx.state.isFull ? t('fullModeOn') : t('fullModeHint')),
    ),
  );

  mount(container,
    el('div.settings-head',
      el('button.mini-btn', { type: 'button', onclick: () => document.getElementById('btn-settings').click() }, `← ${t('back')}`),
      el('h2.settings-title', t('settings'))),
    el('div.settings-grid', display, windowCard, hints, privacy, about));
}
