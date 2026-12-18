import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUID_RE, PLUGIN_ID } from './paths.mjs';

export const DATA_MARKER = '.agy-context-monitor-data.json';
const SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function containsPath(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertSafeDirectoryLocation(path) {
  const target = existsSync(path) ? realpathSync(path) : resolve(path);
  for (const protectedPath of [homedir(), SOURCE_ROOT, process.cwd()]) {
    const canonical = existsSync(protectedPath) ? realpathSync(protectedPath) : resolve(protectedPath);
    if (containsPath(target, canonical)) throw new Error('Refusing to modify a protected directory.');
  }
}

function checkDirectory(path) {
  assertSafeDirectoryLocation(path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Plugin data must be a dedicated, non-symlink directory.');
}

export function assertRegularFile(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing a non-regular plugin data file.');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function ownsDirectory(path) {
  const marker = resolve(path, DATA_MARKER);
  if (!existsSync(marker)) return false;
  assertRegularFile(marker);
  const data = JSON.parse(readFileSync(marker, 'utf8'));
  return data.pluginId === PLUGIN_ID && data.version === 1;
}

function isLegacyDataDirectory(path, entries) {
  if (basename(path) !== PLUGIN_ID || basename(dirname(path)) !== 'plugin_data') return false;
  return entries.every((entry) => {
    const child = resolve(path, entry);
    if (entry === 'timings') {
      const stat = lstatSync(child);
      return !stat.isSymbolicLink() && stat.isDirectory() && readdirSync(child).every((name) => {
        if (!name.endsWith('.jsonl') || !GUID_RE.test(name.slice(0, -6))) return false;
        const record = lstatSync(resolve(child, name));
        return record.isFile() && !record.isSymbolicLink();
      });
    }
    if (!['preferences.json', 'usage-cache.json', 'calibration.json'].includes(entry)) return false;
    const stat = lstatSync(child);
    return stat.isFile() && !stat.isSymbolicLink();
  });
}

/** Claim only a new empty directory or the recognized legacy plugin-data layout. */
export function ensurePrivateDataDirectory(path) {
  assertSafeDirectoryLocation(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  checkDirectory(path);
  if (!ownsDirectory(path)) {
    const entries = readdirSync(path);
    if (entries.length && !isLegacyDataDirectory(path, entries)) {
      throw new Error('Refusing an unowned data directory; use an empty dedicated PLUGIN_DATA directory.');
    }
    try {
      writeFileSync(resolve(path, DATA_MARKER), JSON.stringify({ pluginId: PLUGIN_ID, version: 1 }) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      // Multiple lifecycle hooks may initialize a new data directory concurrently.
      if (err.code !== 'EEXIST' || !ownsDirectory(path)) throw err;
    }
  }
  chmodSync(path, 0o700);
}

export function assertOwnedDataDirectory(path) {
  checkDirectory(path);
  if (!ownsDirectory(path)) {
    throw new Error('Refusing to purge data without a valid plugin ownership marker. Run the hardened plugin once to initialize its dedicated data directory.');
  }
}

export function writePrivateJson(filePath, value) {
  ensurePrivateDataDirectory(dirname(filePath));
  assertRegularFile(filePath);
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Inspect timing JSONL permissions under `timingsDir` without mutating the filesystem.
 * Counts regular UUID `.jsonl` files and how many have mode bits other than `0600`.
 */
export function inspectTimingsPermissions(timingsDir) {
  const result = { exists: false, total: 0, insecure: 0, latestMtimeMs: 0 };
  if (!timingsDir || !existsSync(timingsDir)) return result;
  let dirStat;
  try {
    dirStat = lstatSync(timingsDir);
  } catch {
    return result;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return result;
  result.exists = true;
  let entries;
  try {
    entries = readdirSync(timingsDir);
  } catch {
    return result;
  }
  for (const name of entries) {
    if (!name.endsWith('.jsonl') || !GUID_RE.test(name.slice(0, -6))) continue;
    const full = resolve(timingsDir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      result.total++;
      if ((st.mode & 0o777) !== 0o600) result.insecure++;
      if (st.mtimeMs > result.latestMtimeMs) result.latestMtimeMs = st.mtimeMs;
    } catch {
      // Ignore vanished or unreadable entries.
    }
  }
  return result;
}

/**
 * Migrate legacy `0644` timing JSONL files in `timingsDir` to `0600` (and `0700` on the directory).
 * Rejects symlinks and non-UUID files so unrelated paths are never touched.
 */
export function hardenTimingsPermissions(timingsDir) {
  const result = { checked: 0, hardened: 0, skipped: 0 };
  if (!timingsDir || !existsSync(timingsDir)) return result;
  let dirStat;
  try {
    dirStat = lstatSync(timingsDir);
  } catch {
    return result;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return result;
  try {
    if ((dirStat.mode & 0o777) !== 0o700) chmodSync(timingsDir, 0o700);
  } catch {
    // Non-fatal on platforms without POSIX mode support.
  }
  let entries;
  try {
    entries = readdirSync(timingsDir);
  } catch {
    return result;
  }
  for (const name of entries) {
    if (!name.endsWith('.jsonl') || !GUID_RE.test(name.slice(0, -6))) {
      result.skipped++;
      continue;
    }
    const full = resolve(timingsDir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) {
        result.skipped++;
        continue;
      }
      result.checked++;
      if ((st.mode & 0o777) !== 0o600) {
        chmodSync(full, 0o600);
        result.hardened++;
      }
    } catch {
      result.skipped++;
    }
  }
  return result;
}
