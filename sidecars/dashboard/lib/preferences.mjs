import { existsSync, readFileSync } from 'node:fs';
import { isValidModelKey, isValidPresetId } from './models.mjs';
import { resolvePreferencesPath } from './paths.mjs';
import { writePrivateJson } from './storage.mjs';

const VALID_LOCALES = new Set(['zh-CN', 'en']);
const MAX_OVERRIDES = 32;

export const DEFAULT_PREFERENCES = Object.freeze({
  locale: 'zh-CN',
  capacityOverrides: Object.freeze({}),
  sessionStartPill: true,
  inlineContextAlert: true,
  showConversationTitles: false,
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
 * Preferences schema v4:
 * - `capacityOverrides[modelKey]`: per-model-family window overrides
 * - `sessionStartPill`: inject a 0-token `user_markdown` panel pill at `SessionStart`
 * - `inlineContextAlert`: inject a 0-token `user_markdown` warning once per compaction cycle at >=85%
 * - `showConversationTitles`: opt in to exposing short user-message excerpts to authenticated UI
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
