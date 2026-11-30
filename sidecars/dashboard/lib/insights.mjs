/**
 * Per-conversation insights from the documented session transcript
 * (`transcript_full.jsonl` when present, else `transcript.jsonl`):
 *
 * - per-tool ranking (calls, errors, result size, wall time from the result header)
 * - per-model-call tool names / result size / errors / visible thinking estimate
 * - the largest items currently in context ("context hogs")
 * - handoff material (verbatim user requests, files touched, recent commands)
 *
 * Everything lives in process memory only (bounded cache keyed by mtime/size) and is never
 * written to disk. Raw text is only kept for the handoff brief, which the UI requests explicitly.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { estimateTextTokens } from './composition.mjs';

const MAX_CACHE_ENTRIES = 24;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_HOGS = 8;
const MAX_TOOLS = 40;
const MAX_REQUESTS = 200;
const MAX_REQUEST_CHARS = 4000;
const MAX_COMMANDS = 12;
const MAX_FILES = 40;
const insightsCache = new Map();

const RESULT_HEADER_RE = /^(?:(?:Created At|Completed At): [^\n]*\n)+/;
const CREATED_AT_RE = /Created At: (\S+)/;
const COMPLETED_AT_RE = /Completed At: (\S+)/g;
const EXIT_CODE_RE = /Command exited with code (\d+)/;
const STEP_ERROR_RE = /^(?:Encountered error in step execution|Tool call failed|Error executing tool)/m;
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const EDIT_TOOL_RE = /(?:^|_)(?:edit|write|replace|create|patch|apply)(?:_|$)/i;
const READ_TOOL_RE = /(?:^|_)(?:read|view|open|cat)(?:_|$)/i;
const PATH_ARG_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'file_path', 'path', 'File'];

// Constraint-like sentences in user requests (kept verbatim in the handoff brief).
const CONSTRAINT_RE = /(必须|务必|不要|(?<!能)不能(?!不)|别再|别用|别改|别动|禁止|只能|只用|保持|始终|一律|不允许|严禁|一定要|\bmust\b|\bnever\b|\balways\b|\bdon'?t\b|\bdo not\b|\bonly\b|\bkeep\b|\bavoid\b|\bwithout\b)/i;

function safeToolName(name) {
  return typeof name === 'string' && TOOL_NAME_RE.test(name) ? name : 'unknown';
}

function shortText(value, max) {
  if (typeof value !== 'string') return '';
  const oneLine = value.replace(/\s+/g, ' ').trim();
  const chars = Array.from(oneLine);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : oneLine;
}

function pathArg(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
  }
  return null;
}

/** Short, low-sensitivity label for a tool call: its summary arg or a file basename. */
function toolLabel(args) {
  if (!args || typeof args !== 'object') return '';
  if (typeof args.toolSummary === 'string' && args.toolSummary.trim()) return shortText(args.toolSummary, 40);
  const p = pathArg(args);
  if (p) return shortText(basename(p.replace(/[\\/]+$/, '')), 40);
  if (typeof args.Role === 'string') return shortText(args.Role, 40);
  return '';
}

function parseTs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/** Wall time of a tool from the `Created At` / `Completed At` header of its result. */
function resultDurationMs(content) {
  const created = CREATED_AT_RE.exec(content);
  if (!created) return null;
  let last = null;
  COMPLETED_AT_RE.lastIndex = 0;
  let m;
  while ((m = COMPLETED_AT_RE.exec(content.slice(0, 600))) !== null) last = m[1];
  if (!last) return null;
  const start = parseTs(created[1]);
  const end = parseTs(last);
  return start && end && end >= start ? end - start : null;
}

function isErrorResult(body) {
  const head = body.slice(0, 400);
  const exit = EXIT_CODE_RE.exec(head);
  if (exit) return exit[1] !== '0';
  return STEP_ERROR_RE.test(head);
}

function resolveSource(transcriptPath) {
  if (!transcriptPath) return null;
  const full = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (basename(transcriptPath) === 'transcript.jsonl' && existsSync(full)) return { path: full, source: 'full' };
  return existsSync(transcriptPath) ? { path: transcriptPath, source: 'compact' } : null;
}

function bump(map, key, max) {
  if (!key) return;
  if (!map.has(key) && map.size >= max) return;
  map.set(key, (map.get(key) || 0) + 1);
}

/**
 * Parse the transcript into insights. Returns `null` when no transcript is available.
 */
export function readConversationInsights(transcriptPath) {
  const resolved = resolveSource(transcriptPath);
  if (!resolved) return null;
  let stats;
  try {
    stats = statSync(resolved.path);
  } catch {
    return null;
  }
  if (stats.size > MAX_FILE_BYTES) return null;
  const cached = insightsCache.get(resolved.path);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.value;

  let raw;
  try {
    raw = readFileSync(resolved.path, 'utf8');
  } catch {
    return null;
  }

  const tools = new Map();
  const stepInfo = new Map(); // planner stepIndex -> { tools, resultTokens, errors, toolMs, thinkingTokens }
  let pending = [];
  let pendingIdx = 0;
  let currentPlanner = null;
  let hogItems = [];
  let unattached = []; // user / system items waiting for the next model call
  let turnIndex = 0;
  let thinkingTotal = 0;
  let thinkingTurn = 0;
  let errorCount = 0;
  const requests = [];
  const filesEdited = new Map();
  const filesRead = new Map();
  const commands = [];
  let lastAssistantText = '';
  let lastCheckpointSummary = '';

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
    const stepIndex = Number.isFinite(obj.step_index) ? obj.step_index : null;
    const createdAtMs = parseTs(obj.created_at);

    if (type === 'CHECKPOINT') {
      hogItems = [];
      unattached = [];
      lastCheckpointSummary = content.slice(0, 6000);
      pending = [];
      currentPlanner = null;
      continue;
    }

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      turnIndex++;
      thinkingTurn = 0;
      pending = [];
      currentPlanner = null;
      const match = USER_REQUEST_RE.exec(content);
      const text = (match ? match[1] : content).trim();
      if (text && !/^\/compact\b/i.test(text)) {
        requests.push({ stepIndex, createdAtMs, turnIndex, text: text.slice(0, MAX_REQUEST_CHARS) });
        if (requests.length > MAX_REQUESTS) requests.shift();
      }
      const userItem = { kind: 'user', tool: null, label: '', stepIndex, callStepIndex: null, tokens: estimateTextTokens(content) };
      hogItems.push(userItem);
      unattached.push(userItem);
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const thinkingTokens = estimateTextTokens(typeof obj.thinking === 'string' ? obj.thinking : '');
      thinkingTotal += thinkingTokens;
      thinkingTurn += thinkingTokens;
      currentPlanner = {
        tools: calls.map((tc) => safeToolName(tc?.name)),
        resultTokens: 0,
        errors: 0,
        toolMs: 0,
        thinkingTokens,
        turnIndex,
      };
      if (stepIndex !== null) stepInfo.set(stepIndex, currentPlanner);
      for (const item of unattached) item.callStepIndex = stepIndex;
      unattached = [];
      pending = calls.map((tc) => {
        const name = safeToolName(tc?.name);
        const args = tc?.args ?? tc?.arguments ?? null;
        const p = pathArg(args);
        if (p && EDIT_TOOL_RE.test(name)) bump(filesEdited, p, MAX_FILES);
        else if (p && READ_TOOL_RE.test(name)) bump(filesRead, p, MAX_FILES);
        if (name === 'run_command' && args && typeof args.CommandLine === 'string') {
          commands.push({
            summary: typeof args.toolSummary === 'string' ? shortText(args.toolSummary, 60) : '',
            command: shortText(args.CommandLine, 160),
            stepIndex,
          });
          if (commands.length > MAX_COMMANDS) commands.shift();
        }
        return { name, label: toolLabel(args), stepIndex };
      });
      pendingIdx = 0;
      if (content.trim()) lastAssistantText = content.slice(0, 4000);
      const argsTokens = calls.length ? estimateTextTokens(JSON.stringify(calls)) : 0;
      const replyTokens = estimateTextTokens(content) + argsTokens;
      if (replyTokens > 0) hogItems.push({ kind: 'assistant', tool: null, label: '', stepIndex, callStepIndex: stepIndex, tokens: replyTokens });
      continue;
    }

    if (type === 'GENERIC' && pendingIdx < pending.length) {
      const call = pending[pendingIdx++];
      const body = content.replace(RESULT_HEADER_RE, '');
      const tokens = estimateTextTokens(body);
      const running = obj.status === 'RUNNING';
      const durationMs = running ? null : resultDurationMs(content);
      const error = isErrorResult(body);
      const entry = tools.get(call.name) ?? (tools.size < MAX_TOOLS
        ? { name: call.name, calls: 0, errors: 0, resultTokens: 0, totalMs: 0, timedCalls: 0, maxMs: 0, background: 0 }
        : null);
      if (entry) {
        entry.calls++;
        entry.resultTokens += tokens;
        if (error) entry.errors++;
        if (running) entry.background++;
        if (durationMs !== null) {
          entry.totalMs += durationMs;
          entry.timedCalls++;
          entry.maxMs = Math.max(entry.maxMs, durationMs);
        }
        tools.set(call.name, entry);
      }
      if (error) errorCount++;
      if (currentPlanner) {
        currentPlanner.resultTokens += tokens;
        if (error) currentPlanner.errors++;
        if (durationMs !== null) currentPlanner.toolMs = Math.max(currentPlanner.toolMs, durationMs);
      }
      // Tool results belong to the model call that requested them (the Calls table lists calls only).
      hogItems.push({ kind: 'toolResult', tool: call.name, label: call.label, stepIndex, callStepIndex: call.stepIndex, tokens, error });
      continue;
    }

    if (type === 'ERROR_MESSAGE') {
      errorCount++;
      if (currentPlanner) currentPlanner.errors++;
    }
    const sysText = content || (typeof obj.error === 'string' ? obj.error : '');
    if (sysText) {
      const sysItem = { kind: 'system', tool: null, label: '', stepIndex, callStepIndex: null, tokens: estimateTextTokens(sysText) };
      hogItems.push(sysItem);
      unattached.push(sysItem);
    }
  }

  const contextItemsTokens = hogItems.reduce((a, it) => a + it.tokens, 0);
  const hogs = hogItems
    .filter((it) => it.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, MAX_HOGS);

  const value = {
    source: resolved.source,
    tools: [...tools.values()]
      .map((t) => ({ ...t, avgMs: t.timedCalls ? Math.round(t.totalMs / t.timedCalls) : null }))
      .sort((a, b) => b.calls - a.calls || b.resultTokens - a.resultTokens),
    stepInfo,
    hogs,
    contextItemsTokens,
    errorCount,
    thinking: { totalTokens: thinkingTotal, currentTurnTokens: thinkingTurn },
    handoff: {
      requests,
      filesEdited: [...filesEdited.entries()].sort((a, b) => b[1] - a[1]),
      filesRead: [...filesRead.entries()].sort((a, b) => b[1] - a[1]),
      commands,
      lastAssistantText,
      lastCheckpointSummary,
    },
  };
  if (insightsCache.size >= MAX_CACHE_ENTRIES) insightsCache.delete(insightsCache.keys().next().value);
  insightsCache.set(resolved.path, { mtimeMs: stats.mtimeMs, size: stats.size, value });
  return value;
}

/** Scale estimated hog sizes to the measured context (same factor as the composition view). */
export function summarizeInsightsForMetrics(insights, { usedTokens = 0, outputTokens = 0, justCompacted = false } = {}) {
  if (!insights) return null;
  const factor = insights.contextItemsTokens > usedTokens && usedTokens > 0
    ? usedTokens / insights.contextItemsTokens
    : 1;
  const hogs = justCompacted
    ? []
    : insights.hogs.map((h) => {
      const tokens = Math.round(h.tokens * factor);
      return {
        kind: h.kind,
        tool: h.tool,
        label: h.label,
        stepIndex: h.stepIndex,
        callStepIndex: h.callStepIndex ?? null,
        tokens,
        error: Boolean(h.error),
        percent: usedTokens > 0 ? Number(((tokens / usedTokens) * 100).toFixed(1)) : 0,
      };
    });
  const thinkingTotal = insights.thinking.totalTokens;
  return {
    source: insights.source,
    tools: insights.tools,
    hogs,
    errorCount: insights.errorCount,
    thinking: {
      totalTokens: thinkingTotal,
      currentTurnTokens: insights.thinking.currentTurnTokens,
      outputShare: outputTokens > 0 ? Number(Math.min(100, (thinkingTotal / outputTokens) * 100).toFixed(1)) : 0,
    },
  };
}

function extractConstraints(requests) {
  const seen = new Set();
  const out = [];
  for (const req of requests) {
    for (const rawLine of req.text.split(/\r?\n|(?<=[。！？!?；;])/)) {
      const line = rawLine.trim();
      if (line.length < 4 || line.length > 300 || !CONSTRAINT_RE.test(line)) continue;
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out.slice(-15);
}

function fence(text) {
  return text.replace(/```/g, '`\u200b``');
}

/**
 * Build a Markdown handoff brief for continuing the work in a fresh conversation.
 * `labels` comes from the UI locale so the brief matches the dashboard language.
 */
export function buildHandoffMarkdown(insights, metrics, { zh = true, title = null } = {}) {
  const L = zh
    ? {
      head: '交接摘要', conv: '会话', model: '模型', context: '上下文', calls: '调用', compactions: '压缩',
      requests: '用户需求（原文，按时间顺序）', constraints: '用户约束与偏好（原文摘录）', files: '涉及文件',
      edited: '修改', read: '读取', commands: '最近命令', lastReply: '最近一次回复（节选）',
      summary: '上次压缩摘要（节选）', next: '续聊提示词', nextBody: '请先阅读以上交接摘要，遵守其中的用户约束，继续完成尚未完成的工作；开始前先简要确认你理解的当前进度和下一步。',
      none: '（无）', more: '更早的 {n} 条已省略',
    }
    : {
      head: 'Handoff brief', conv: 'Conversation', model: 'Model', context: 'Context', calls: 'Calls', compactions: 'Compactions',
      requests: 'User requests (verbatim, chronological)', constraints: 'User constraints & preferences (verbatim)', files: 'Files touched',
      edited: 'Edited', read: 'Read', commands: 'Recent commands', lastReply: 'Latest reply (excerpt)',
      summary: 'Last compaction summary (excerpt)', next: 'Prompt to continue', nextBody: 'Read the handoff brief above, follow the user constraints in it, and continue the unfinished work. First confirm briefly what you understand the current progress and next step to be.',
      none: '(none)', more: '{n} earlier requests omitted',
    };
  const h = insights?.handoff ?? { requests: [], filesEdited: [], filesRead: [], commands: [], lastAssistantText: '', lastCheckpointSummary: '' };
  const ctx = metrics?.context ?? {};
  const lines = [];
  lines.push(`# ${L.head}${title ? ` · ${title}` : ''}`, '');
  lines.push(`- ${L.conv}: \`${metrics?.conversationId ?? '-'}\``);
  if (metrics?.model?.name) lines.push(`- ${L.model}: ${metrics.model.name}`);
  if (ctx.totalTokens) lines.push(`- ${L.context}: ${Math.round(ctx.usedTokens || 0).toLocaleString('en-US')} / ${Math.round(ctx.totalTokens).toLocaleString('en-US')} (${Number(ctx.usedPercent || 0).toFixed(1)}%)`);
  if (metrics?.sessionTotals) lines.push(`- ${L.calls}: ${metrics.sessionTotals.plannerSteps} · ${L.compactions}: ${metrics.compaction?.count ?? 0}`);
  lines.push('');

  const reqs = h.requests.slice(-12);
  lines.push(`## ${L.requests}`, '');
  if (h.requests.length > reqs.length) lines.push(`> ${L.more.replace('{n}', String(h.requests.length - reqs.length))}`, '');
  if (!reqs.length) lines.push(L.none);
  reqs.forEach((r, i) => {
    const when = r.createdAtMs ? new Date(r.createdAtMs).toISOString().slice(5, 16).replace('T', ' ') : '';
    const text = r.text.length > 800 ? `${r.text.slice(0, 800)}…` : r.text;
    lines.push(`${i + 1}. ${when ? `[${when}] ` : ''}${text.replace(/\n+/g, '\n   ')}`);
  });
  lines.push('');

  const constraints = extractConstraints(h.requests);
  if (constraints.length) {
    lines.push(`## ${L.constraints}`, '');
    for (const c of constraints) lines.push(`- ${c}`);
    lines.push('');
  }

  if (h.filesEdited.length || h.filesRead.length) {
    lines.push(`## ${L.files}`, '');
    if (h.filesEdited.length) lines.push(`**${L.edited}**`, ...h.filesEdited.slice(0, 15).map(([p, n]) => `- \`${p}\`${n > 1 ? ` ×${n}` : ''}`), '');
    if (h.filesRead.length) lines.push(`**${L.read}**`, ...h.filesRead.slice(0, 10).map(([p, n]) => `- \`${p}\`${n > 1 ? ` ×${n}` : ''}`), '');
  }

  if (h.commands.length) {
    lines.push(`## ${L.commands}`, '');
    for (const c of h.commands.slice(-8)) lines.push(`- ${c.summary ? `${c.summary}: ` : ''}\`${c.command.replace(/`/g, "'")}\``);
    lines.push('');
  }

  if (h.lastCheckpointSummary) {
    const excerpt = h.lastCheckpointSummary.length > 2500 ? `${h.lastCheckpointSummary.slice(0, 2500)}…` : h.lastCheckpointSummary;
    lines.push(`## ${L.summary}`, '', '```text', fence(excerpt), '```', '');
  }

  if (h.lastAssistantText) {
    const excerpt = h.lastAssistantText.length > 1500 ? `${h.lastAssistantText.slice(0, 1500)}…` : h.lastAssistantText;
    lines.push(`## ${L.lastReply}`, '', '```text', fence(excerpt), '```', '');
  }

  lines.push(`## ${L.next}`, '', L.nextBody, '');
  return lines.join('\n');
}

export function clearInsightsCache() {
  insightsCache.clear();
}
