import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const PLUGIN_ID = 'agy-context-monitor';
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const VALID_SURFACES = Object.freeze(['desktop', 'ide', 'cli']);

export const KNOWN_SURFACE_DIRS = Object.freeze([
  Object.freeze({ dirName: 'antigravity', surface: 'desktop' }),
  Object.freeze({ dirName: 'antigravity-ide', surface: 'ide' }),
  Object.freeze({ dirName: 'antigravity-cli', surface: 'cli' }),
]);

const KNOWN_SURFACE_DIR_NAMES = new Set(KNOWN_SURFACE_DIRS.map((d) => d.dirName));

/**
 * Validate whether a string is a UUID conversation identifier.
 * Rejecting non-UUID values protects transcript and timing file lookups from path traversal.
 */
export function isValidConversationId(value) {
  return typeof value === 'string' && GUID_RE.test(value.trim());
}

/**
 * Infer the Antigravity product surface (`desktop` | `ide` | `cli`) from a path.
 */
export function resolveSurfaceFromPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return 'desktop';
  const normalized = filePath.replace(/\\/g, '/');
  if (/(?:^|\/)antigravity-cli(?:\/|$)/.test(normalized)) return 'cli';
  if (/(?:^|\/)antigravity-ide(?:\/|$)/.test(normalized)) return 'ide';
  return 'desktop';
}

/**
 * Extract a privacy-safe workspace folder basename from a path or `file://` URI.
 * Never retains parent user directories or query strings.
 */
export function sanitizeWorkspaceName(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {
      cleaned = cleaned.replace(/^file:\/\/+/, '/');
    }
  }
  cleaned = cleaned.replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const base = basename(cleaned)
    .replace(/[\u0000-\u001f\u007f/\\]/g, '')
    .trim();
  if (!base || base === '.' || base === '..') return null;
  return Array.from(base).slice(0, 48).join('');
}

/**
 * Resolve Antigravity's root appData directory (e.g. `~/.gemini/antigravity`).
 * Checks explicit overrides first, then walks up from `ANTIGRAVITY_EXECUTABLE_DATA_DIR`
 * matching the official pattern (`<appData>/sidecar_data/<plugin>/<sidecar>/data`).
 */
export function resolveAppDataDir(env = process.env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    return resolve(env.ANTIGRAVITY_APP_DATA_DIR);
  }

  const sidecarData = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (sidecarData) {
    let cursor = resolve(sidecarData);
    for (let depth = 0; depth < 8; depth++) {
      if (basename(cursor) === 'sidecar_data') {
        return dirname(cursor);
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  return join(homedir(), '.gemini', 'antigravity');
}

/**
 * Discover all Antigravity product appData directories (`antigravity`, `antigravity-ide`, `antigravity-cli`).
 *
 * Production hosts inject `ANTIGRAVITY_APP_DATA_DIR` pointing at one surface directory (e.g.
 * `~/.gemini/antigravity`) without setting `ANTIGRAVITY_GEMINI_ROOT`, so sibling surface dirs
 * under the same parent are discovered whenever the primary directory matches a known surface name.
 * Isolated temp directories in unit tests (whose basename is arbitrary, e.g. `agy-test-xxx`) stay
 * isolated unless `ANTIGRAVITY_GEMINI_ROOT` is explicitly provided.
 */
export function resolveAllAppDataRoots(env = process.env) {
  const primary = resolveAppDataDir(env);
  const seen = new Set([primary]);
  const roots = [{ surface: resolveSurfaceFromPath(primary), appDataDir: primary }];

  const allowSiblings = Boolean(env.ANTIGRAVITY_GEMINI_ROOT)
    || !env.ANTIGRAVITY_APP_DATA_DIR
    || KNOWN_SURFACE_DIR_NAMES.has(basename(primary));
  if (!allowSiblings) {
    return roots;
  }

  const geminiRoot = env.ANTIGRAVITY_GEMINI_ROOT
    ? resolve(env.ANTIGRAVITY_GEMINI_ROOT)
    : dirname(primary);

  for (const { dirName, surface } of KNOWN_SURFACE_DIRS) {
    const candidate = join(geminiRoot, dirName);
    if (seen.has(candidate)) continue;
    if (existsSync(join(candidate, 'brain'))) {
      seen.add(candidate);
      roots.push({ surface, appDataDir: candidate });
    }
  }

  return roots;
}

/**
 * Inspect discovery status across all three Antigravity surfaces (`desktop`, `ide`, `cli`).
 */
export function inspectAppDataRoots(env = process.env) {
  const primary = resolveAppDataDir(env);
  const primarySurface = resolveSurfaceFromPath(primary);
  const allowSiblings = Boolean(env.ANTIGRAVITY_GEMINI_ROOT)
    || !env.ANTIGRAVITY_APP_DATA_DIR
    || KNOWN_SURFACE_DIR_NAMES.has(basename(primary));
  const geminiRoot = env.ANTIGRAVITY_GEMINI_ROOT
    ? resolve(env.ANTIGRAVITY_GEMINI_ROOT)
    : dirname(primary);

  return KNOWN_SURFACE_DIRS.map(({ dirName, surface }) => {
    if (surface === primarySurface) {
      const brainExists = existsSync(join(primary, 'brain'));
      return { surface, dirName: basename(primary), appDataDir: primary, detected: brainExists, isPrimary: true };
    }
    if (!allowSiblings) {
      return { surface, dirName, appDataDir: null, detected: false, isPrimary: false };
    }
    const candidate = join(geminiRoot, dirName);
    const brainExists = existsSync(join(candidate, 'brain'));
    return { surface, dirName, appDataDir: brainExists ? candidate : null, detected: brainExists, isPrimary: false };
  });
}

/**
 * Derive `<appDataDir>` from a canonical transcript path
 * (`<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`).
 */
export function deriveAppDataDirFromTranscriptPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const resolved = resolve(filePath.trim());
  const logsDir = dirname(resolved);
  const sysDir = dirname(logsDir);
  const convDir = dirname(sysDir);
  const brainDir = dirname(convDir);
  if (
    basename(logsDir) === 'logs' &&
    basename(sysDir) === '.system_generated' &&
    GUID_RE.test(basename(convDir)) &&
    basename(brainDir) === 'brain'
  ) {
    return dirname(brainDir);
  }
  return null;
}

/**
 * Resolve persistent plugin data storage directory (`<appData>/plugin_data/<plugin>`).
 */
export function resolvePluginDataDir(env = process.env, pluginId = PLUGIN_ID) {
  if (env.PLUGIN_DATA) {
    return resolve(env.PLUGIN_DATA);
  }
  return join(resolveAppDataDir(env), 'plugin_data', pluginId);
}

export function resolveBrainDir(env = process.env) {
  return join(resolveAppDataDir(env), 'brain');
}

export function resolveTranscriptPath(conversationId, env = process.env) {
  if (!isValidConversationId(conversationId)) {
    throw new RangeError(`Invalid conversationId: ${String(conversationId)}`);
  }
  const id = conversationId.trim();
  const primaryPath = join(resolveBrainDir(env), id, '.system_generated', 'logs', 'transcript.jsonl');
  if (existsSync(primaryPath)) {
    return primaryPath;
  }
  for (const root of resolveAllAppDataRoots(env)) {
    const candidate = join(root.appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return primaryPath;
}

export function resolveTimingsPath(conversationId, env = process.env) {
  if (!isValidConversationId(conversationId)) {
    throw new RangeError(`Invalid conversationId: ${String(conversationId)}`);
  }
  const id = conversationId.trim();
  const primaryPath = join(resolvePluginDataDir(env), 'timings', `${id}.jsonl`);
  if (existsSync(primaryPath)) {
    return primaryPath;
  }
  for (const root of resolveAllAppDataRoots(env)) {
    const candidate = join(root.appDataDir, 'plugin_data', PLUGIN_ID, 'timings', `${id}.jsonl`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return primaryPath;
}

export function resolvePreferencesPath(env = process.env) {
  return join(resolvePluginDataDir(env), 'preferences.json');
}

export function resolveUsageCachePath(env = process.env) {
  return join(resolvePluginDataDir(env), 'usage-cache.json');
}

export function resolveCalibrationPath(env = process.env) {
  return join(resolvePluginDataDir(env), 'calibration.json');
}

/**
 * Locate the official Antigravity `sidecar_sdk` entrypoint if available.
 */
export function resolveSidecarSdkUrl(env = process.env) {
  const candidates = [
    env.SIDECAR_SDK_PATH,
    join(resolveAppDataDir(env), 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}
