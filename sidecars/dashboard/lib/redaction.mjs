/**
 * Automatic redaction for handoff briefs:
 * - `secret`: private keys (standard PKCS#8 and labeled PEM), API keys, OAuth/JWT/Bearer tokens,
 *   auth headers, bare/prefixed/camelCase/JSON secret key-value pairs (including spaces inside
 *   quotes and numeric passwords), URL passwords, and sensitive query parameters
 * - `command`: sensitive command-line flag values (`--password`, `--token`, `--secret`, `--cookie`,
 *   `-u user:pass`, auth `-H`), including quoted values containing spaces
 * - `path`: local absolute filesystem paths (Unix, Windows, and `file://` URIs, including paths
 *   containing spaces), preserving only the basename
 *
 * Security model:
 * - Item IDs are content-addressed per-process HMAC tokens (`s_<hex>`, `c_<hex>`, `p_<hex>`), so
 *   a path ID can never silently collide with a secret ID when conversation history shifts.
 * - Briefs carry a `revision` token so selective restoration detects stale previews cleanly.
 * - Under Privacy Mode, item previews omit directory and file names completely.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { basename } from 'node:path';

const SESSION_HMAC_KEY = randomBytes(32);

function contentId(category, original) {
  const prefix = category === 'secret' ? 's' : (category === 'command' ? 'c' : 'p');
  const digest = createHmac('sha256', SESSION_HMAC_KEY)
    .update(`${category}\0${original}`)
    .digest('hex')
    .slice(0, 16);
  return `${prefix}_${digest}`;
}

export function computeBriefRevision(text) {
  return createHmac('sha256', SESSION_HMAC_KEY)
    .update(String(text || ''))
    .digest('hex')
    .slice(0, 16);
}

// Exclude `file://` from network URLs so `file:///Users/...` local URIs are always redacted as paths.
const NETWORK_URL_SPAN_RE = /(?!file:\/\/)[a-z][a-z0-9+.-]{1,15}:\/\/[^\s<>'"`)\]]+/gi;
const PEM_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----[\s\S]{1,16384}?-----END (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----/g;

const TOKEN_PATTERNS = [
  { re: /\bAIza[0-9A-Za-z_-]{20,64}\b/g, replacement: '[REDACTED:API_KEY]' },
  { re: /\bya29\.[0-9A-Za-z_.-]{20,256}\b/g, replacement: '[REDACTED:OAUTH_TOKEN]' },
  { re: /\bsk-(?:proj-|ant-[a-z0-9]{2,16}-)?[A-Za-z0-9_-]{16,160}\b/g, replacement: '[REDACTED:API_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,100}\b|\bgithub_pat_[A-Za-z0-9_]{20,120}\b/g, replacement: '[REDACTED:GITHUB_TOKEN]' },
  { re: /\bxox[baprs]-[0-9A-Za-z-]{10,120}\b/g, replacement: '[REDACTED:SLACK_TOKEN]' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: '[REDACTED:AWS_KEY]' },
  { re: /\beyJ[A-Za-z0-9_-]{8,256}\.eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,256}\b/g, replacement: '[REDACTED:JWT]' },
];

const BEARER_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,512})/gi;
const AUTH_HEADER_QUOTED_RE = /(["']?(?:x-api-key|x-auth-token|x-sidecar-token|x-antigravity-csrf-token|authorization)["']?\s*[:=]\s*)(?:"((?:Bearer\s+|Basic\s+)?[^"\\\r\n]{4,256})"|'((?:Bearer\s+|Basic\s+)?[^'\\\r\n]{4,256})')/gi;
const AUTH_HEADER_UNQUOTED_RE = /((?:x-api-key|x-auth-token|x-sidecar-token|x-antigravity-csrf-token|authorization)\s*[:=]\s*)((?:Bearer\s+|Basic\s+)?[^'"\s`,;)\]\r\n]{6,256})/gi;

const SECRET_KEY_CORE = '(?:[A-Za-z][A-Za-z0-9_.-]{0,36})?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|csrf[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|secret|token)';
// Quoted key-value / JSON secrets (handles spaces inside quotes & numeric passwords).
const KV_SECRET_QUOTED_RE = new RegExp(
  `(?:^|[\\s\`({[,?&;])(["']?(${SECRET_KEY_CORE})["']?\\s*[:=]\\s*)(?:"([^"\\\\\\r\\n]{3,256})"|'([^'\\\\\\r\\n]{3,256})')`,
  'gi'
);
// Unquoted key-value secrets (handles `password=956231`, `token=...`, `API_KEY=...`, `?api_key=...`).
const KV_SECRET_UNQUOTED_RE = new RegExp(
  `(?:^|[\\s\`({[,?&;])((${SECRET_KEY_CORE})\\s*[:=]\\s*)([^'"\\s\`,;)}\\]&\\r\\n]{4,256})`,
  'gi'
);
const URL_CRED_RE = /((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp|ftp|sftp):\/\/[^/\s:@]{1,64}:)([^/\s@]{3,128})(@)/gi;

// Sensitive command flags: quoted (supports spaces inside quotes) and unquoted.
const CMD_FLAG_QUOTED_RE = /((?:^|[\s`'"])--(?:password|passwd|pass|token|secret|api-key|apikey|auth|cookie|client-secret|access-token|private-key)(?:=|\s+))(?:"([^"\\\r\n]{3,256})"|'([^'\\\r\n]{3,256})')/gi;
const CMD_FLAG_UNQUOTED_RE = /((?:^|[\s`'"])--(?:password|passwd|pass|token|secret|api-key|apikey|auth|cookie|client-secret|access-token|private-key)(?:=|\s+))([^'"\s`\r\n]{3,256})/gi;
const CMD_USER_PASS_QUOTED_RE = /((?:^|[\s`'"])(?:-u|--user)(?:=|\s+))(?:"([^"\\\r\n:]{1,64}:)([^"\\\r\n]{2,128})"|'([^'\\\r\n:]{1,64}:)([^'\\\r\n]{2,128})')/gi;
const CMD_USER_PASS_UNQUOTED_RE = /((?:^|[\s`'"])(?:-u|--user)(?:=|\s+)[^'"\s`:\r\n]{1,64}:)([^'"\s`\r\n]{3,128})/gi;
const CMD_COOKIE_QUOTED_RE = /((?:^|[\s`'"])-b\s+)(?:"([^"\\\r\n]{4,256})"|'([^'\\\r\n]{4,256})')/gi;
const CMD_COOKIE_UNQUOTED_RE = /((?:^|[\s`'"])-b\s+)([^'"\s`\r\n]{6,256})/gi;
const CMD_HEADER_SECRET_RE = /((?:^|[\s`'"])(?:-H|--header)\s+['"](?:Authorization|Cookie|X-Api-Key|X-Auth-Token|X-Sidecar-Token|X-Antigravity-Csrf-Token)\s*:\s*)([^'"\r\n]{4,256})/gi;

// Local paths: quoted/backticked (supports arbitrary spaces) and unquoted (supports multi-space
// directory segments ending in `/` or `\` and multi-space filenames ending in `.ext`).
const UNIX_ROOTS = '(?:Users|home|var|private|etc|opt|tmp|root|Volumes|mnt|srv|Applications|Library|usr|repo|workspace|workspaces|projects?|src)';
const UNIX_SEG_CHAR = `[^\\s\`'"<>|*?()\\[\\],;/]`;
const UNIX_DIR_SEG = `(?:(?!${UNIX_SEG_CHAR}*\\.[A-Za-z]{1,6} )${UNIX_SEG_CHAR}+(?: [A-Za-z0-9._()+-]{1,40}){1,5}\\/|${UNIX_SEG_CHAR}+\\/)`;
const UNIX_FINAL_SEG = `(?:(?!${UNIX_SEG_CHAR}*\\.[A-Za-z]{1,6} )${UNIX_SEG_CHAR}+(?: [A-Za-z0-9._()+-]{1,40}){1,4}\\.[A-Za-z0-9]{1,8}(?=[\\s,.;:!?)'"\`]|$)|${UNIX_SEG_CHAR}+)`;
const WIN_SEG_CHAR = `[^\\s\`'"<>|*?()\\[\\],;\\\\]`;
const WIN_DIR_SEG = `(?:(?!${WIN_SEG_CHAR}*\\.[A-Za-z]{1,6} )${WIN_SEG_CHAR}+(?: [A-Za-z0-9._()+-]{1,40}){1,5}\\\\|${WIN_SEG_CHAR}+\\\\)`;
const WIN_FINAL_SEG = `(?:(?!${WIN_SEG_CHAR}*\\.[A-Za-z]{1,6} )${WIN_SEG_CHAR}+(?: [A-Za-z0-9._()+-]{1,40}){1,4}\\.[A-Za-z0-9]{1,8}(?=[\\s,.;:!?)'"\`]|$)|${WIN_SEG_CHAR}+)`;

const QUOTED_FILE_URI_RE = /([`'"])(file:\/\/(?:localhost)?\/(?:[A-Za-z]:\/)?[^`'"\r\n<>|*?\]]+)\1/gi;
const UNQUOTED_FILE_URI_RE = new RegExp(
  `file:\\/\\/(?:localhost)?\\/(?:[A-Za-z]:\\/)?(?:${UNIX_DIR_SEG})*(?:${UNIX_FINAL_SEG})?`,
  'gi'
);
const QUOTED_UNIX_PATH_RE = new RegExp(`([\`'"])(\\/${UNIX_ROOTS}(?:\\/[^\`'"\\r\\n<>|*?]+)+)\\1`, 'g');
const UNQUOTED_UNIX_PATH_RE = new RegExp(
  `(^|[\\s(\`'"\\[,:])(\\/${UNIX_ROOTS}\\/(?:${UNIX_DIR_SEG})*(?:${UNIX_FINAL_SEG})?)`,
  'g'
);
const QUOTED_WIN_PATH_RE = /([`'"])([A-Za-z]:\\(?:[^`'"\r\n<>|*?\\]+\\)+[^`'"\r\n<>|*?\\]*)\1/g;
const UNQUOTED_WIN_PATH_RE = new RegExp(
  `(^|[\\s(\`'"\\[,:])([A-Za-z]:\\\\(?:${WIN_DIR_SEG})+(?:${WIN_FINAL_SEG})?)`,
  'g'
);

const BENIGN_SECRET_VALUES = new Set([
  'true', 'false', 'null', 'none', 'undefined', 'auto', 'default', 'example',
  'placeholder', 'redacted', 'changeme', 'your_token', 'your-token', 'your_api_key',
  'your-api-key', 'localhost', 'string', 'number', 'boolean', 'object', 'empty', 'unset',
]);

const EXPLICIT_CREDENTIAL_KEY_RE = /password|passwd|pass|secret|api[_-]?key|private[_-]?key|cookie/i;

function isBenignValue(value, keyName = '') {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (BENIGN_SECRET_VALUES.has(lower)) return true;
  if (/^\[REDACTED:[A-Z_]+\]$/.test(trimmed)) return true;
  if (/^<[^>]+>$/.test(trimmed) || /^\$\{?[A-Za-z0-9_]+\}?$/.test(trimmed)) return true;
  // Explicit credential keys (e.g. `password=956231`) must NEVER skip pure numeric values.
  if (!EXPLICIT_CREDENTIAL_KEY_RE.test(keyName) && /^\d{1,5}$/.test(trimmed)) return true;
  return false;
}

function maskPreview(category, original, { privacyMode = false } = {}) {
  if (privacyMode) {
    return category === 'path' ? '[PATH]' : '••••••••';
  }
  if (category === 'path') {
    const withoutScheme = original.replace(/^file:\/\/(?:localhost)?/i, '');
    const cleaned = withoutScheme.replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]+/).filter(Boolean);
    if (parts.length >= 2) {
      return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
    return `…/${basename(cleaned) || 'path'}`;
  }
  const s = String(original || '').replace(/\s+/g, ' ').trim();
  if (s.length <= 8) return '••••••••';
  const head = s.slice(0, 4);
  const tail = s.slice(-3);
  return `${head}…${tail}`;
}

function formatPathReplacement(rawPath, isFileUri = false, { privacyMode = false } = {}) {
  const prefix = isFileUri ? 'file://[PATH]' : '[PATH]';
  if (privacyMode) {
    return prefix;
  }
  const withoutScheme = rawPath.replace(/^file:\/\/(?:localhost)?/i, '');
  const trailingSlash = /[\\/]$/.test(withoutScheme);
  const cleaned = withoutScheme.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 2 && (parts[0] === 'Users' || parts[0] === 'home')) {
    return `${prefix}/<home>${trailingSlash ? '/' : ''}`;
  }
  if (parts.length === 3 && /^[A-Za-z]:$/.test(parts[0]) && parts[1].toLowerCase() === 'users') {
    return `${prefix}/<home>${trailingSlash ? '/' : ''}`;
  }
  const base = parts[parts.length - 1];
  if (!base || base === '.' || base === '..') return prefix;
  return `${prefix}/${base}${trailingSlash ? '/' : ''}`;
}

function collectNetworkUrlRanges(text) {
  const ranges = [];
  NETWORK_URL_SPAN_RE.lastIndex = 0;
  let m;
  while ((m = NETWORK_URL_SPAN_RE.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function insideAnyRange(start, end, ranges) {
  for (const [rs, re] of ranges) {
    if (start >= rs && end <= re) return true;
    if (rs > end) break;
  }
  return false;
}

/**
 * Analyze `text` and produce auto-redacted markdown + content-addressed item metadata + revision.
 * Priority: `secret` (1) > `command` (2) > `path` (3).
 */
export function redactHandoffText(text, { restoreIds = null, privacyMode = false } = {}) {
  if (typeof text !== 'string' || !text) {
    return {
      revision: computeBriefRevision(''),
      markdown: '',
      segments: [],
      redaction: {
        total: 0,
        byCategory: { secret: 0, command: 0, path: 0 },
        items: [],
      },
    };
  }

  const candidates = [];
  const add = (start, end, category, priority, replacement) => {
    if (end <= start) return;
    const original = text.slice(start, end);
    if (!original) return;
    candidates.push({ start, end, category, priority, replacement, original });
  };

  // 1. Secrets & credentials (priority 1)
  PEM_KEY_RE.lastIndex = 0;
  let m;
  while ((m = PEM_KEY_RE.exec(text)) !== null) {
    add(m.index, m.index + m[0].length, 'secret', 1, '[REDACTED:PRIVATE_KEY]');
  }

  for (const { re, replacement } of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      add(m.index, m.index + m[0].length, 'secret', 1, replacement);
    }
  }

  URL_CRED_RE.lastIndex = 0;
  while ((m = URL_CRED_RE.exec(text)) !== null) {
    const start = m.index + m[1].length;
    const end = start + m[2].length;
    if (!isBenignValue(m[2], 'password')) {
      add(start, end, 'secret', 1, '[REDACTED:PASSWORD]');
    }
  }

  BEARER_RE.lastIndex = 0;
  while ((m = BEARER_RE.exec(text)) !== null) {
    const tokenVal = m[2];
    if (!isBenignValue(tokenVal, 'token')) {
      const start = m.index + m[0].length - tokenVal.length;
      add(start, m.index + m[0].length, 'secret', 1, '[REDACTED:TOKEN]');
    }
  }

  AUTH_HEADER_QUOTED_RE.lastIndex = 0;
  while ((m = AUTH_HEADER_QUOTED_RE.exec(text)) !== null) {
    const val = m[2] ?? m[3];
    if (val && !isBenignValue(val, 'authorization')) {
      const start = m.index + m[1].length + 1; // skip opening quote
      add(start, start + val.length, 'secret', 1, '[REDACTED:TOKEN]');
    }
  }

  AUTH_HEADER_UNQUOTED_RE.lastIndex = 0;
  while ((m = AUTH_HEADER_UNQUOTED_RE.exec(text)) !== null) {
    const val = m[2];
    if (val && !isBenignValue(val, 'authorization')) {
      const start = m.index + m[1].length;
      add(start, start + val.length, 'secret', 1, '[REDACTED:TOKEN]');
    }
  }

  KV_SECRET_QUOTED_RE.lastIndex = 0;
  while ((m = KV_SECRET_QUOTED_RE.exec(text)) !== null) {
    const keyName = m[2] || '';
    const val = m[3] ?? m[4];
    if (val && !isBenignValue(val, keyName)) {
      const leadLen = m[0].length - m[1].length - val.length - 2; // 2 quotes
      const start = m.index + leadLen + m[1].length + 1;
      add(start, start + val.length, 'secret', 1, '[REDACTED:SECRET]');
    }
  }

  KV_SECRET_UNQUOTED_RE.lastIndex = 0;
  while ((m = KV_SECRET_UNQUOTED_RE.exec(text)) !== null) {
    const keyName = m[2] || '';
    const val = m[3];
    if (val && !isBenignValue(val, keyName)) {
      const leadLen = m[0].length - m[1].length - val.length;
      const start = m.index + leadLen + m[1].length;
      add(start, start + val.length, 'secret', 1, '[REDACTED:SECRET]');
    }
  }

  // 2. Sensitive command arguments (priority 2)
  for (const re of [CMD_FLAG_QUOTED_RE, CMD_COOKIE_QUOTED_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const val = m[2] ?? m[3];
      if (val && !isBenignValue(val, 'password')) {
        const start = m.index + m[1].length + 1;
        add(start, start + val.length, 'command', 2, '[REDACTED:CMD_ARG]');
      }
    }
  }

  CMD_USER_PASS_QUOTED_RE.lastIndex = 0;
  while ((m = CMD_USER_PASS_QUOTED_RE.exec(text)) !== null) {
    const userPart = m[2] ?? m[4];
    const passVal = m[3] ?? m[5];
    if (passVal && !isBenignValue(passVal, 'password')) {
      const start = m.index + m[1].length + 1 + userPart.length;
      add(start, start + passVal.length, 'command', 2, '[REDACTED:CMD_ARG]');
    }
  }

  for (const re of [CMD_FLAG_UNQUOTED_RE, CMD_USER_PASS_UNQUOTED_RE, CMD_COOKIE_UNQUOTED_RE, CMD_HEADER_SECRET_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const val = m[2];
      if (val && !isBenignValue(val, 'password')) {
        const start = m.index + m[1].length;
        add(start, start + val.length, 'command', 2, '[REDACTED:CMD_ARG]');
      }
    }
  }

  // 3. Local file:// URIs and absolute filesystem paths (priority 3; never match inside network URLs)
  const pathOpts = { privacyMode };
  QUOTED_FILE_URI_RE.lastIndex = 0;
  while ((m = QUOTED_FILE_URI_RE.exec(text)) !== null) {
    const raw = m[2].replace(/[.,;:!?)]+$/, '');
    if (raw.length < 10) continue;
    const start = m.index + 1;
    add(start, start + raw.length, 'path', 3, formatPathReplacement(raw, true, pathOpts));
  }
  UNQUOTED_FILE_URI_RE.lastIndex = 0;
  while ((m = UNQUOTED_FILE_URI_RE.exec(text)) !== null) {
    const raw = m[0].replace(/[.,;:!?)]+$/, '');
    if (raw.length < 10) continue;
    add(m.index, m.index + raw.length, 'path', 3, formatPathReplacement(raw, true, pathOpts));
  }

  const urlRanges = collectNetworkUrlRanges(text);
  for (const re of [QUOTED_UNIX_PATH_RE, QUOTED_WIN_PATH_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const rawPath = m[2].replace(/[.,;:!?)]+$/, '');
      if (!rawPath || rawPath.length < 4) continue;
      const start = m.index + 1;
      const end = start + rawPath.length;
      if (insideAnyRange(start, end, urlRanges)) continue;
      add(start, end, 'path', 3, formatPathReplacement(rawPath, false, pathOpts));
    }
  }
  for (const re of [UNQUOTED_UNIX_PATH_RE, UNQUOTED_WIN_PATH_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const prefix = m[1];
      const rawPath = m[2].replace(/[.,;:!?)]+$/, '');
      if (!rawPath || rawPath.length < 4) continue;
      const start = m.index + prefix.length;
      const end = start + rawPath.length;
      if (insideAnyRange(start, end, urlRanges)) continue;
      add(start, end, 'path', 3, formatPathReplacement(rawPath, false, pathOpts));
    }
  }

  // Resolve overlaps: higher priority first, then earlier start, then longer match.
  candidates.sort((a, b) => a.priority - b.priority || a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const accepted = [];
  for (const cand of candidates) {
    let overlaps = false;
    for (const acc of accepted) {
      if (cand.start < acc.end && cand.end > acc.start) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) accepted.push(cand);
  }
  accepted.sort((a, b) => a.start - b.start);

  const itemByKey = new Map();
  const items = [];
  const byCategory = { secret: 0, command: 0, path: 0 };
  const segments = [];
  let cursor = 0;

  for (const span of accepted) {
    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start) });
    }
    const groupKey = `${span.category}\0${span.original}`;
    let item = itemByKey.get(groupKey);
    if (!item) {
      item = {
        id: contentId(span.category, span.original),
        category: span.category,
        replacement: span.replacement,
        preview: maskPreview(span.category, span.original, { privacyMode }),
        count: 0,
      };
      itemByKey.set(groupKey, item);
      items.push(item);
    }
    item.count += 1;
    byCategory[span.category] = (byCategory[span.category] || 0) + 1;

    segments.push({
      id: item.id,
      category: span.category,
      original: span.original,
      replacement: span.replacement,
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) });
  }

  const disabled = !privacyMode && restoreIds
    ? (restoreIds instanceof Set ? restoreIds : new Set(restoreIds))
    : null;
  const markdown = disabled && disabled.size > 0
    ? applyRedactionSelections(segments, disabled)
    : segments.map((s) => (s.id ? s.replacement : s.text)).join('');

  return {
    revision: computeBriefRevision(text),
    markdown,
    segments,
    redaction: {
      total: accepted.length,
      byCategory,
      items,
    },
  };
}

/**
 * Reconstruct markdown from `segments` given an optional set/list of disabled redaction IDs
 * (items the user explicitly opted to unredact before copying).
 */
export function applyRedactionSelections(segments, disabledIds = []) {
  const disabled = disabledIds instanceof Set ? disabledIds : new Set(disabledIds);
  return (segments || [])
    .map((seg) => (seg.id ? (disabled.has(seg.id) ? seg.original : seg.replacement) : seg.text))
    .join('');
}
