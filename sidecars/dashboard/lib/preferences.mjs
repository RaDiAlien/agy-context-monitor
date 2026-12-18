import { existsSync, readFileSync } from 'node:fs';
import { isValidModelKey, isValidPresetId } from './models.mjs';
import { resolvePreferencesPath, VALID_SURFACES } from './paths.mjs';
import { writePrivateJson } from './storage.mjs';

const VALID_LOCALES = new Set(['zh-CN', 'en']);
const VALID_UI_STYLES = new Set(['paper', 'classic']);
const VALID_THEMES = new Set(['auto', 'light', 'dark']);
const VALID_FONT_SCALES = new Set(['sm', 'md', 'lg']);
const VALID_FONT_FAMILIES = new Set(['auto', 'google', 'anthropic', 'system']);
const VALID_CHART_SCALES = new Set(['linear', 'log']);
const VALID_HISTORY_RANGES = new Set([1, 7, 14, 30, 90]);
export const VALID_CURRENCIES = Object.freeze(['USD', 'CNY', 'EUR', 'JPY', 'GBP', 'HKD']);
const VALID_CURRENCY_SET = new Set(VALID_CURRENCIES);
const VALID_NUMBER_STYLES = new Set(['auto', 'western', 'cjk']);
const VALID_BUDGET_METRICS = new Set(['cost', 'freshTokens']);
const isValidRate = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1_000_000);
const MAX_OVERRIDES = 32;
const MAX_ALERT_THRESHOLDS = 5;

// UI-only display settings: [key, validator]. Unknown or invalid values fall back to defaults.
const DISPLAY_KEYS = [
  ['uiStyle', (v) => VALID_UI_STYLES.has(v)],
  ['theme', (v) => VALID_THEMES.has(v)],
  ['fontScale', (v) => VALID_FONT_SCALES.has(v)],
  ['fontFamily', (v) => VALID_FONT_FAMILIES.has(v)],
  ['chartScale', (v) => VALID_CHART_SCALES.has(v)],
  ['historyRange', (v) => VALID_HISTORY_RANGES.has(v)],
  ['currency', (v) => VALID_CURRENCY_SET.has(v)],
  ['usdRate', isValidRate],
  ['numberStyle', (v) => VALID_NUMBER_STYLES.has(v)],
];

export const DEFAULT_ENABLED_SURFACES = Object.freeze({
  desktop: true,
  ide: true,
  cli: true,
});

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze([70, 85, 95]);

export const DEFAULT_DAILY_BUDGET = Object.freeze({
  enabled: false,
  metric: 'cost',
  limit: 20,
  warnPercent: 80,
});

export const DEFAULT_PREFERENCES = Object.freeze({
  locale: 'zh-CN',
  capacityOverrides: Object.freeze({}),
  sessionStartPill: true,
  inlineContextAlert: true,
  alertThresholds: DEFAULT_ALERT_THRESHOLDS,
  showConversationTitles: false,
  privacyMode: false,
  uiStyle: 'paper',
  theme: 'auto',
  fontScale: 'md',
  fontFamily: 'auto',
  chartScale: 'linear',
  historyRange: 30,
  currency: 'USD',
  usdRate: null,
  numberStyle: 'auto',
  keepLedger: true,
  enabledSurfaces: DEFAULT_ENABLED_SURFACES,
  dailyBudget: DEFAULT_DAILY_BUDGET,
});

function sanitizeEnabledSurfaces(input, fallback = DEFAULT_ENABLED_SURFACES) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_ENABLED_SURFACES;
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const surface of VALID_SURFACES) {
    out[surface] = typeof src[surface] === 'boolean'
      ? src[surface]
      : (typeof base[surface] === 'boolean' ? base[surface] : true);
  }
  return out;
}

function sanitizeAlertThresholds(input, fallback = DEFAULT_ALERT_THRESHOLDS) {
  if (!Array.isArray(input)) {
    return Array.isArray(fallback) ? [...fallback] : [...DEFAULT_ALERT_THRESHOLDS];
  }
  const uniq = new Set();
  for (const raw of input) {
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n >= 30 && n <= 99) uniq.add(n);
  }
  const sorted = [...uniq].sort((a, b) => a - b).slice(0, MAX_ALERT_THRESHOLDS);
  return sorted.length > 0 ? sorted : [...DEFAULT_ALERT_THRESHOLDS];
}

function sanitizeDailyBudget(input, fallback = DEFAULT_DAILY_BUDGET) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_DAILY_BUDGET;
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const enabled = typeof src.enabled === 'boolean'
    ? src.enabled
    : (typeof base.enabled === 'boolean' ? base.enabled : false);
  const metric = VALID_BUDGET_METRICS.has(src.metric)
    ? src.metric
    : (VALID_BUDGET_METRICS.has(base.metric) ? base.metric : 'cost');
  const rawLimit = Number(src.limit);
  const baseLimit = Number(base.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 && rawLimit <= 10_000_000_000
    ? Number(rawLimit.toFixed(metric === 'cost' ? 2 : 0))
    : (Number.isFinite(baseLimit) && baseLimit > 0 ? baseLimit : DEFAULT_DAILY_BUDGET.limit);
  const rawWarn = Math.round(Number(src.warnPercent));
  const baseWarn = Math.round(Number(base.warnPercent));
  const warnPercent = Number.isFinite(rawWarn) && rawWarn >= 50 && rawWarn <= 99
    ? rawWarn
    : (Number.isFinite(baseWarn) && baseWarn >= 50 && baseWarn <= 99 ? baseWarn : DEFAULT_DAILY_BUDGET.warnPercent);
  return { enabled, metric, limit, warnPercent };
}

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
 * Preferences schema v8:
 * - `capacityOverrides[modelKey]`: per-model-family window overrides
 * - `sessionStartPill`: inject a 0-token `user_markdown` panel pill at `SessionStart`
 * - `inlineContextAlert`: inject 0-token `user_markdown` tiered alerts per compaction cycle
 * - v8: `alertThresholds`: sorted unique percentages in 30..99 (default `[70, 85, 95]`)
 * - `showConversationTitles`: opt in to exposing short user-message excerpts to authenticated UI
 * - v8: `privacyMode`: one-click masking of titles, workspaces, file labels, and strict handoff redaction
 * - `theme`, `fontScale`, `fontFamily`, `chartScale`, `historyRange`, `currency`, `usdRate`, `numberStyle`, `keepLedger`
 * - v7: `enabledSurfaces`: `{ desktop, ide, cli }` independent cross-surface telemetry switches
 * - v8: `dailyBudget`: `{ enabled, metric: 'cost' | 'freshTokens', limit, warnPercent }`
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
    alertThresholds: sanitizeAlertThresholds(obj.alertThresholds),
    showConversationTitles: obj.showConversationTitles === true,
    privacyMode: obj.privacyMode === true,
    keepLedger: typeof obj.keepLedger === 'boolean' ? obj.keepLedger : DEFAULT_PREFERENCES.keepLedger,
    enabledSurfaces: sanitizeEnabledSurfaces(obj.enabledSurfaces),
    dailyBudget: sanitizeDailyBudget(obj.dailyBudget),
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
 * Apply a partial preference patch and persist atomically with 0600 permissions.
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
    alertThresholds: Array.isArray(body.alertThresholds)
      ? sanitizeAlertThresholds(body.alertThresholds, current.alertThresholds)
      : current.alertThresholds,
    showConversationTitles: typeof body.showConversationTitles === 'boolean'
      ? body.showConversationTitles
      : current.showConversationTitles,
    privacyMode: typeof body.privacyMode === 'boolean'
      ? body.privacyMode
      : current.privacyMode,
    keepLedger: typeof body.keepLedger === 'boolean' ? body.keepLedger : current.keepLedger,
    enabledSurfaces: sanitizeEnabledSurfaces(body.enabledSurfaces, current.enabledSurfaces),
    dailyBudget: sanitizeDailyBudget(body.dailyBudget, current.dailyBudget),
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
