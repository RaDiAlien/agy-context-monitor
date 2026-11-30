/**
 * Context composition estimate for the live context window.
 *
 * Reads the documented session transcript (`transcript_full.jsonl` when present, else
 * `transcript.jsonl`) and estimates how the conversation part of the context is split into
 * categories. Text is measured transiently; only per-category token estimates are kept.
 *
 * The system prompt, tool / MCP schemas, rules and skills are not visible in the transcript,
 * so callers derive them as the residual between the measured prompt size and this estimate.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const COMPOSITION_CATEGORIES = Object.freeze([
  'userMessages',
  'assistantText',
  'thinking',
  'toolCalls',
  'toolResults',
  'systemMessages',
  'checkpointSummary',
]);

const MAX_CACHE_ENTRIES = 64;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const PER_MESSAGE_OVERHEAD = 6;
const compositionCache = new Map();

function emptyCategories() {
  return Object.fromEntries(COMPOSITION_CATEGORIES.map((key) => [key, 0]));
}

/**
 * Rough token estimate: CJK ideographs/kana/hangul ≈ 0.8 token each; other text ≈ 3.9 chars
 * per token (3.45 for JSON/code-dense text).
 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  let punct = 0;
  const sampleEnd = Math.min(text.length, 4000);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff)) {
      cjk++;
    } else if (i < sampleEnd && (c === 123 || c === 125 || c === 91 || c === 93 || c === 58 || c === 34 || c === 60 || c === 62 || c === 92)) {
      punct++;
    }
  }
  const other = text.length - cjk;
  const charsPerToken = punct / sampleEnd > 0.08 ? 3.45 : 3.9;
  return Math.ceil(cjk * 0.8 + other / charsPerToken);
}

function toolCallsText(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  try {
    return JSON.stringify(toolCalls);
  } catch {
    return '';
  }
}

function resolveCompositionSource(transcriptPath) {
  if (!transcriptPath) return null;
  const full = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (basename(transcriptPath) === 'transcript.jsonl' && existsSync(full)) {
    return { path: full, source: 'full' };
  }
  return existsSync(transcriptPath) ? { path: transcriptPath, source: 'compact' } : null;
}

/**
 * Estimate per-category tokens of the *current* context: everything since the latest
 * CHECKPOINT (whose summary replaces the earlier history). Thinking is only counted for the
 * current user turn, since earlier reasoning is not replayed.
 */
export function readContextComposition(transcriptPath) {
  const resolved = resolveCompositionSource(transcriptPath);
  if (!resolved) return null;

  let stats;
  try {
    stats = statSync(resolved.path);
  } catch {
    return null;
  }
  if (stats.size > MAX_FILE_BYTES) return null;
  const cached = compositionCache.get(resolved.path);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.value;
  }

  let raw;
  try {
    raw = readFileSync(resolved.path, 'utf8');
  } catch {
    return null;
  }

  let categories = emptyCategories();
  let messages = 0;
  let sinceStepIndex = 0;
  let checkpointCount = 0;

  for (const line of raw.split('\n')) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const type = typeof obj.type === 'string' ? obj.type : '';
    const source = typeof obj.source === 'string' ? obj.source : '';
    const content = typeof obj.content === 'string' ? obj.content : '';

    if (type === 'CHECKPOINT') {
      categories = emptyCategories();
      messages = 1;
      checkpointCount++;
      sinceStepIndex = Number.isFinite(obj.step_index) ? obj.step_index : sinceStepIndex;
      const summaryTokens = Number.isFinite(obj.output_tokens) && obj.output_tokens > 0
        ? Math.trunc(obj.output_tokens)
        : estimateTextTokens(content);
      categories.checkpointSummary = summaryTokens;
      continue;
    }

    messages++;
    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      categories.userMessages += estimateTextTokens(content);
      categories.thinking = 0; // A new user turn: earlier reasoning is not replayed.
    } else if (type === 'PLANNER_RESPONSE') {
      categories.assistantText += estimateTextTokens(content);
      categories.toolCalls += estimateTextTokens(toolCallsText(obj.tool_calls));
      categories.thinking += estimateTextTokens(typeof obj.thinking === 'string' ? obj.thinking : '');
    } else if (source === 'SYSTEM' || type === 'SYSTEM_MESSAGE' || type === 'ERROR_MESSAGE') {
      categories.systemMessages += estimateTextTokens(content || (typeof obj.error === 'string' ? obj.error : ''));
    } else {
      categories.toolResults += estimateTextTokens(content);
    }
  }

  const overhead = messages * PER_MESSAGE_OVERHEAD;
  categories.toolResults += Math.round(overhead / 2);
  categories.assistantText += overhead - Math.round(overhead / 2);
  const conversationTokens = Object.values(categories).reduce((a, b) => a + b, 0);

  const value = {
    source: resolved.source,
    sinceStepIndex,
    checkpointCount,
    categories,
    conversationTokens,
  };
  if (compositionCache.size >= MAX_CACHE_ENTRIES) {
    compositionCache.delete(compositionCache.keys().next().value);
  }
  compositionCache.set(resolved.path, { mtimeMs: stats.mtimeMs, size: stats.size, value });
  return value;
}

/**
 * Scale the raw estimate to the measured context size. The residual becomes
 * `systemAndTools` (system prompt + tool/MCP schemas + rules + skills).
 */
export function buildCompositionBreakdown(raw, { usedTokens, justCompacted = false } = {}) {
  const total = Math.max(0, Math.round(usedTokens || 0));
  if (!raw || total <= 0) return null;

  const scaled = { ...raw.categories };
  let systemAndTools;
  let overEstimated = false;
  if (justCompacted) {
    for (const key of COMPOSITION_CATEGORIES) scaled[key] = 0;
    scaled.checkpointSummary = total;
    systemAndTools = 0;
  } else if (raw.conversationTokens > total) {
    overEstimated = true;
    const factor = total / raw.conversationTokens;
    for (const key of COMPOSITION_CATEGORIES) scaled[key] = Math.round(scaled[key] * factor);
    systemAndTools = 0;
  } else {
    systemAndTools = total - raw.conversationTokens;
  }

  const items = [
    ...COMPOSITION_CATEGORIES.map((key) => ({ key, tokens: scaled[key] })),
    { key: 'systemAndTools', tokens: systemAndTools },
  ].map((item) => ({ ...item, percent: Number(((item.tokens / total) * 100).toFixed(1)) }));

  return {
    estimated: true,
    source: raw.source,
    totalTokens: total,
    overEstimated,
    sinceStepIndex: raw.sinceStepIndex,
    items,
  };
}

export function clearCompositionCache() {
  compositionCache.clear();
}
