/**
 * Fetch user-visible conversation titles from Antigravity's documented local
 * `product.v1.ConversationService/ListConversations` endpoint.
 *
 * Security & privacy:
 * - Only contacts loopback (`127.0.0.1`, `localhost`, `[::1]`) addresses so the CSRF token
 *   is never sent off-host.
 * - Keeps titles strictly in process memory with a short TTL (never written to disk).
 * - Fails silently in standalone/offline mode so callers fall back to transcript headers.
 */
import { GUID_RE } from './paths.mjs';

const LOOPBACK_ADDR_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const DEFAULT_TTL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_PAGES = 5;
const MAX_TITLE_CHARS = 80;
const MAX_SUMMARY_CHARS = 40;

const cacheByAddress = new Map();

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  const match = LOOPBACK_ADDR_RE.exec(address.trim());
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function sanitizeHostTitle(raw, maxChars = MAX_TITLE_CHARS) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function getCacheEntry(addr) {
  let entry = cacheByAddress.get(addr);
  if (!entry) {
    entry = { fetchedAt: 0, map: new Map(), inflight: null };
    cacheByAddress.set(addr, entry);
  }
  return entry;
}

async function fetchPages(addr, csrf, { timeoutMs, maxPages }) {
  const map = new Map();
  let pageToken = '';
  const url = `http://${addr}/product.v1.ConversationService/ListConversations`;
  for (let page = 0; page < maxPages; page++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let data;
    try {
      const body = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) break;
      data = await res.json();
    } finally {
      clearTimeout(timer);
    }

    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    for (const conv of list) {
      const id = typeof conv?.id === 'string' ? conv.id.trim().toLowerCase() : '';
      if (!GUID_RE.test(id)) continue;
      const annTitle = sanitizeHostTitle(conv?.annotations?.title, MAX_TITLE_CHARS);
      if (annTitle) {
        map.set(id, { title: annTitle, source: 'host-title' });
        continue;
      }
      const summary = sanitizeHostTitle(conv?.state?.summary, MAX_SUMMARY_CHARS);
      if (summary) {
        map.set(id, { title: summary, source: 'host-summary' });
      }
    }

    pageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : '';
    if (!pageToken) break;
  }
  return map;
}

/**
 * Refresh (if stale or forced) and return the in-memory `Map<conversationId, { title, source }>`.
 * Never throws; returns the last known map (or empty map) if the language server is unavailable.
 */
export async function fetchHostConversationTitles(
  env = process.env,
  { force = false, ttlMs = DEFAULT_TTL_MS, timeoutMs = DEFAULT_TIMEOUT_MS, maxPages = DEFAULT_MAX_PAGES } = {}
) {
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const csrf = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (!addr || !csrf || !isLoopbackAddress(addr)) {
    return new Map();
  }

  const entry = getCacheEntry(addr);
  if (!force && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < ttlMs) {
    return entry.map;
  }
  if (entry.inflight) {
    return entry.inflight;
  }

  entry.inflight = fetchPages(addr, csrf, { timeoutMs, maxPages })
    .then((nextMap) => {
      entry.map = nextMap;
      entry.fetchedAt = Date.now();
      return entry.map;
    })
    .catch(() => entry.map)
    .finally(() => {
      entry.inflight = null;
    });

  return entry.inflight;
}

/** Synchronous view of the cached host titles for `env.ANTIGRAVITY_LS_ADDRESS`. */
export function getCachedHostTitles(env = process.env) {
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  if (!addr || !isLoopbackAddress(addr)) return new Map();
  return cacheByAddress.get(addr)?.map ?? new Map();
}

export function clearHostTitlesCache() {
  cacheByAddress.clear();
}
