// Shared formatting + DOM helpers (no dependencies, CSP-safe: no innerHTML with data).
import { t, isZh } from './i18n.js';

export const AGENT_MODEL_LABEL = '__agents__';

// Display-only number settings (currency, unit style), set from preferences by main.js.
const CURRENCY = {
  USD: { symbol: '$', rate: 1, decimals: 2 },
  CNY: { symbol: '¥', rate: 7.2, decimals: 2 },
  EUR: { symbol: '€', rate: 0.92, decimals: 2 },
  JPY: { symbol: '¥', rate: 150, decimals: 0 },
  GBP: { symbol: '£', rate: 0.79, decimals: 2 },
  HKD: { symbol: 'HK$', rate: 7.8, decimals: 2 },
};
export const CURRENCY_CODES = Object.keys(CURRENCY);
const numberConfig = { currency: 'USD', rate: 1, cjk: false };

export function defaultRate(code) {
  return CURRENCY[code]?.rate ?? 1;
}

export function configureNumbers({ currency = 'USD', usdRate = null, numberStyle = 'auto' } = {}) {
  numberConfig.currency = CURRENCY[currency] ? currency : 'USD';
  numberConfig.rate = Number.isFinite(usdRate) && usdRate > 0 ? usdRate : CURRENCY[numberConfig.currency].rate;
  numberConfig.cjk = numberStyle === 'cjk' || (numberStyle === 'auto' && isZh());
}

function trimZeros(text) {
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

function formatCjk(num, axis) {
  const abs = Math.abs(num);
  const fix = (v, d) => (axis ? trimZeros(v.toFixed(1)) : v.toFixed(d));
  if (abs >= 1e8) return `${fix(num / 1e8, abs >= 1e10 ? 0 : 2)}亿`;
  if (abs >= 1e4) return `${fix(num / 1e4, abs >= 1e6 ? 0 : abs >= 1e5 ? 1 : 2)}万`;
  return String(Math.round(num));
}

export function formatTokens(num) {
  if (!Number.isFinite(num)) return '0';
  if (numberConfig.cjk) return formatCjk(num, false);
  const abs = Math.abs(num);
  if (abs >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(num / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : abs >= 10_000_000 ? 1 : 2)}M`;
  if (abs >= 100_000) return `${(num / 1_000).toFixed(0)}K`;
  if (abs >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
  if (abs >= 1_000) return `${(num / 1_000).toFixed(2)}K`;
  return String(Math.round(num));
}

const BINARY_WINDOW_LABELS = new Map([
  [131_072, '128K'],
  [262_144, '256K'],
  [524_288, '512K'],
  [1_048_576, '1M'],
  [2_097_152, '2M'],
]);

/** Context window ceiling always formatted in K / M (matching model specs and presets). */
export function formatCapacity(num) {
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (BINARY_WINDOW_LABELS.has(num)) return BINARY_WINDOW_LABELS.get(num);
  if (num >= 1_000_000) return `${trimZeros((num / 1_000_000).toFixed(2))}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return String(Math.round(num));
}

/** Compact Y-axis tick label without trailing `.00` zeros (e.g. `0`, `1K`, `10M`, `1.5M`). */
export function formatAxisTokens(num) {
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (numberConfig.cjk) return formatCjk(num, true);
  const trim = (v, unit) => `${Number(v.toFixed(1))}${unit}`;
  if (num >= 1_000_000_000) return trim(num / 1_000_000_000, 'B');
  if (num >= 1_000_000) return trim(num / 1_000_000, 'M');
  if (num >= 1_000) return trim(num / 1_000, 'K');
  return String(Math.round(num));
}

/** Money from a USD amount, shown in the configured display currency. */
export function formatUsd(amount) {
  const cur = CURRENCY[numberConfig.currency];
  const val = (Number(amount) || 0) * numberConfig.rate;
  const sym = cur.symbol;
  if (val <= 0) return `${sym}0`;
  const minUnit = cur.decimals === 0 ? 1 : 0.01;
  if (val < minUnit) return `<${sym}${minUnit}`;
  if (numberConfig.cjk && val >= 1e4) return `${sym}${formatCjk(val, true)}`;
  if (cur.decimals === 0) return `${sym}${Math.round(val).toLocaleString('en-US')}`;
  if (val < 10) return `${sym}${val.toFixed(2)}`;
  if (val < 1000) return `${sym}${val.toFixed(1)}`;
  return `${sym}${Math.round(val).toLocaleString('en-US')}`;
}

export function formatPercent(value, digits = 1) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(digits)}%` : '--';
}

export function formatDuration(sec) {
  if (!Number.isFinite(sec)) return '--';
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${String(s).padStart(2, '0')}s`;
}

export function formatMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  return formatDuration(ms / 1000);
}

export function formatClock(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatRelative(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diffSec = Math.max(0, (Date.now() - ms) / 1000);
  if (diffSec < 60) return t('justNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return isZh() ? `${mins} 分钟前` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return isZh() ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return isZh() ? `${days} 天前` : `${days}d ago`;
}

export function displayModel(name) {
  if (!name || name === 'Unknown') return t('unknownModel');
  if (name === AGENT_MODEL_LABEL) return t('agentModel');
  return name;
}

// An already running older sidecar may only send the combined error count.
export function toolFailureCount(step) {
  return step.toolFailureCount ?? (step.toolCount || step.tools?.length ? step.toolErrors || 0 : 0);
}

export function shortModel(name) {
  return displayModel(name).replace(/\s*\((?:XHigh|High|Medium|Low|Minimal|Max|Thinking|Default)\)$/i, '');
}

/**
 * Tiny element builder: el('div.card.row', { title, onclick, dataset, style }, ...children).
 * Strings become text nodes; never parses HTML.
 */
export function el(spec, props, ...children) {
  const [tag, ...classes] = spec.split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className += ` ${value}`;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(node, child);
    else node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function $(id) {
  return document.getElementById(id);
}

/** Atomically replace a container's children in one DOM operation (no intermediate height collapse). */
export function mount(container, ...children) {
  const frag = document.createDocumentFragment();
  appendChildren(frag, children);
  container.replaceChildren(frag);
  return container;
}

export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export const CATEGORY_COLORS = {
  userMessages: 'var(--c-user)',
  assistantText: 'var(--c-assistant)',
  thinking: 'var(--c-thinking)',
  toolCalls: 'var(--c-toolcall)',
  toolResults: 'var(--c-toolresult)',
  systemMessages: 'var(--c-system)',
  checkpointSummary: 'var(--c-checkpoint)',
  systemAndTools: 'var(--c-residual)',
};

/** Stable color for an arbitrary label (model / workspace) from the chart palette. */
export function paletteColor(label, index = null) {
  const n = 8;
  let idx = index;
  if (idx === null) {
    let h = 0;
    for (const ch of String(label)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    idx = h % n;
  }
  return `var(--p${(idx % n) + 1})`;
}
