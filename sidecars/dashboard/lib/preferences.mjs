import { existsSync, readFileSync } from 'node:fs';
import { isValidModelKey, isValidPresetId } from './models.mjs';
import { resolvePreferencesPath } from './paths.mjs';
import { writePrivateJson } from './storage.mjs';

const VALID_LOCALES = new Set(['zh-CN', 'en']);
const VALID_THEMES = new Set(['auto', 'light', 'dark']);
const VALID_FONT_SCALES = new Set(['sm', 'md', 'lg']);
const VALID_FONT_FAMILIES = new Set(['auto', 'google', 'anthropic', 'system']);
const VALID_CHART_SCALES = new Set(['linear', 'log']);
const VALID_HISTORY_RANGES = new Set([1, 7, 14, 30, 90]);
export const VALID_CURRENCIES = Object.freeze(['USD', 'CNY', 'EUR', 'JPY', 'GBP', 'HKD']);
const VALID_CURRENCY_SET = new Set(VALID_CURRENCIES);
const VALID_NUMBER_STYLES = new Set(['auto', 'western', 'cjk']);
const isValidRate = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1_000_000);
const MAX_OVERRIDES = 32;

// UI-only display settings: [key, validator]. Unknown or invalid values fall back to defaults.
const DISPLAY_KEYS = [
  ['theme', (v) => VALID_THEMES.has(v)],
  ['fontScale', (v) => VALID_FONT_SCALES.has(v)],
  ['fontFamily', (v) => VALID_FONT_FAMILIES.has(v)],
  ['chartScale', (v) => VALID_CHART_SCALES.has(v)],
  ['historyRange', (v) => VALID_HISTORY_RANGES.has(v)],
  ['currency', (v) => VALID_CURRENCY_SET.has(v)],
  ['usdRate', isValidRate],
  ['numberStyle', (v) => VALID_NUMBER_STYLES.has(v)],
];

export const DEFAULT_PREFERENCES = Object.freeze({
  locale: 'zh-CN',
  capacityOverrides: Object.freeze({}),
  sessionStartPill: true,
  inlineContextAlert: true,
  showConversationTitles: false,
  theme: 'auto',
  fontScale: 'md',
  fontFamily: 'auto',
  chartScale: 'linear',
  historyRange: 30,
  currency: 'USD',
  usdRate: null,
  numberStyle: 'auto',
  keepLedger: true,
});

function sanitizeOverrides(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, preset] of Object.entries(input).slice(0, MAX_OVERRIDES)) {
    if (isValidModelKey(key) && isValidPresetId(preset) && preset !== 'auto') {
      out[key] = preset;
    }
  }
  return out;
}

/**
 * Preferences schema v6:
 * - `capacityOverrides[modelKey]`: per-model-family window overrides
 * - `sessionStartPill`: inject a 0-token `user_markdown` panel pill at `SessionStart`
 * - `inlineContextAlert`: inject a 0-token `user_markdown` warning once per compaction cycle at >=85%
 * - `showConversationTitles`: opt in to exposing short user-message excerpts to authenticated UI
 * - `theme` (`auto`|`light`|`dark`), `fontScale` (`sm`|`md`|`lg`), `chartScale` (`linear`|`log`),
 *   `historyRange` (1|7|14|30|90 days): dashboard display settings
 * - v6: `currency` (USD|CNY|EUR|JPY|GBP|HKD), `usdRate` (custom units per USD or null for the
 *   built-in rate), `numberStyle` (`auto`|`western` K/M|`cjk` 万/亿), `keepLedger` (keep token
 *   totals of deleted conversations in the private usage cache), `fontFamily` (`auto`|`google`|`anthropic`|`system`)
 */
export function sanitizePreferences(input) {
  const obj = input && typeof input === 'object' ? input : {};
  return {
    locale: VALID_LOCALES.has(obj.locale) ? obj.locale : DEFAULT_PREFERENCES.locale,
    capacityOverrides: sanitizeOverrides(obj.capacityOverrides),
    sessionStartPill: typeof obj.sessionStartPill === 'boolean'
      ? obj.sessionStartPill
      : DEFAULT_PREFERENCES.sessionStartPill,
    inlineContextAlert: typeof obj.inlineContextAlert === 'boolean'
      ? obj.inlineContextAlert
      : DEFAULT_PREFERENCES.inlineContextAlert,
    showConversationTitles: obj.showConversationTitles === true,
    keepLedger: typeof obj.keepLedger === 'boolean' ? obj.keepLedger : DEFAULT_PREFERENCES.keepLedger,
    ...Object.fromEntries(DISPLAY_KEYS.map(([key, valid]) => [key, valid(obj[key]) ? obj[key] : DEFAULT_PREFERENCES[key]])),
  };
}

export function readPreferences(env = process.env) {
  const filePath = resolvePreferencesPath(env);
  try {
    if (!existsSync(filePath)) {
      return sanitizePreferences({});
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    return sanitizePreferences(raw);
  } catch {
    return sanitizePreferences({});
  }
}

/**
 * Apply a patch: `{ locale }`, `{ sessionStartPill }`, `{ inlineContextAlert }`,
 * and/or `{ capacityOverride: { modelKey, preset } }` (`preset: 'auto'` removes the override).
 */
export function writePreferences(patch, env = process.env) {
  const current = readPreferences(env);
  const body = patch && typeof patch === 'object' ? patch : {};
  const next = {
    locale: body.locale ?? current.locale,
    capacityOverrides: { ...current.capacityOverrides },
    sessionStartPill: typeof body.sessionStartPill === 'boolean'
      ? body.sessionStartPill
      : current.sessionStartPill,
    inlineContextAlert: typeof body.inlineContextAlert === 'boolean'
      ? body.inlineContextAlert
      : current.inlineContextAlert,
    showConversationTitles: typeof body.showConversationTitles === 'boolean'
      ? body.showConversationTitles
      : current.showConversationTitles,
    keepLedger: typeof body.keepLedger === 'boolean' ? body.keepLedger : current.keepLedger,
    ...Object.fromEntries(DISPLAY_KEYS.map(([key, valid]) => [key, valid(body[key]) ? body[key] : current[key]])),
  };

  const override = body.capacityOverride;
  if (override && typeof override === 'object' && isValidModelKey(override.modelKey) && isValidPresetId(override.preset)) {
    if (override.preset === 'auto') {
      delete next.capacityOverrides[override.modelKey];
    } else {
      next.capacityOverrides[override.modelKey] = override.preset;
    }
  }

  const sanitized = sanitizePreferences(next);
  const filePath = resolvePreferencesPath(env);
  writePrivateJson(filePath, sanitized);
  return sanitized;
}
