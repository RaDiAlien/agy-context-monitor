/**
 * Per-conversation insights from the documented session transcript
 * (`transcript_full.jsonl` when present, else `transcript.jsonl`):
 *
 * - `readConversationInsights`: cached aggregate metrics ONLY (per-tool ranking, per-call metadata,
 *   largest context hogs, visible thinking estimate). Never extracts or retains verbatim user text,
 *   commands, assistant text, or file paths in memory.
 * - `readConversationHandoff`: uncached, on-demand extraction of handoff material strictly when
 *   the user explicitly requests a handoff brief.
 * - `buildHandoffBrief` / `buildHandoffMarkdown`: builds Markdown with automatic redaction of
 *   secrets, tokens, sensitive command arguments, and local absolute paths by default.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { estimateTextTokens } from './composition.mjs';
import { redactHandoffText } from './redaction.mjs';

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
 * Parse the transcript into aggregate insights ONLY (cached by mtime/size).
 * Never extracts or retains verbatim user prompts, commands, file paths, or replies in memory.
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
  const turnStatsMap = new Map(); // turnIndex -> { turnIndex, userTokens, assistantTokens, thinkingTokens, systemTokens, toolResultsTokens, byTool: Map, compactedInTurn }
  let cycleTools = new Map(); // toolName -> { name, calls, tokens, errors } since latest CHECKPOINT
  let pending = [];
  let pendingIdx = 0;
  const pendingById = new Map();
  let currentPlanner = null;
  let hogItems = [];
  let unattached = []; // user / system items waiting for the next model call
  let turnIndex = 0;
  let thinkingTotal = 0;
  let thinkingTurn = 0;
  let errorCount = 0;

  const ensureTurn = (idx) => {
    let t = turnStatsMap.get(idx);
    if (!t) {
      t = {
        turnIndex: idx,
        userTokens: 0,
        assistantTokens: 0,
        thinkingTokens: 0,
        systemTokens: 0,
        toolResultsTokens: 0,
        byTool: new Map(),
        compactedInTurn: false,
      };
      turnStatsMap.set(idx, t);
    }
    return t;
  };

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

    if (type === 'CHECKPOINT') {
      hogItems = [];
      unattached = [];
      pending = [];
      pendingById.clear();
      currentPlanner = null;
      cycleTools = new Map();
      if (turnIndex > 0) ensureTurn(turnIndex).compactedInTurn = true;
      continue;
    }

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      turnIndex++;
      thinkingTurn = 0;
      pending = [];
      pendingById.clear();
      currentPlanner = null;
      const uToks = estimateTextTokens(content);
      ensureTurn(turnIndex).userTokens += uToks;
      const userItem = { kind: 'user', tool: null, label: '', stepIndex, callStepIndex: null, tokens: uToks };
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
        toolLabel: '',
        resultTokens: 0,
        errors: 0,
        failedTools: [],
        toolMs: 0,
        thinkingTokens,
        turnIndex,
      };
      if (stepIndex !== null) stepInfo.set(stepIndex, currentPlanner);
      for (const item of unattached) item.callStepIndex = stepIndex;
      unattached = [];
      pendingById.clear();
      pending = calls.map((tc) => {
        const name = safeToolName(tc?.name);
        const args = tc?.args ?? tc?.arguments ?? null;
        const label = toolLabel(args);
        if (label && !currentPlanner.toolLabel) currentPlanner.toolLabel = label;
        const call = { name, label, stepIndex };
        if (tc?.id != null) pendingById.set(tc.id, call);
        return call;
      });
      pendingIdx = 0;
      const argsTokens = calls.length ? estimateTextTokens(JSON.stringify(calls)) : 0;
      const replyTokens = estimateTextTokens(content) + argsTokens;
      if (turnIndex > 0) {
        const ts = ensureTurn(turnIndex);
        ts.assistantTokens += replyTokens;
        ts.thinkingTokens += thinkingTokens;
      }
      if (replyTokens > 0) hogItems.push({ kind: 'assistant', tool: null, label: '', stepIndex, callStepIndex: stepIndex, tokens: replyTokens });
      continue;
    }

    if (type === 'GENERIC' && pendingIdx < pending.length) {
      // Parallel results can arrive out of order. Older logs omit the call ID.
      const resultId = obj.tool_call_id ?? obj.toolCallId;
      const call = resultId != null && pendingById.size ? pendingById.get(resultId) : pending[pendingIdx];
      if (!call || call.done) continue;
      call.done = true;
      while (pending[pendingIdx]?.done) pendingIdx++;
      const body = content.replace(RESULT_HEADER_RE, '');
      const tokens = estimateTextTokens(body);
      const running = obj.status === 'RUNNING';
      const durationMs = running ? null : resultDurationMs(content);
      const error = obj.status === 'FAILED' || obj.status === 'ERROR' || isErrorResult(body);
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
        if (error) {
          currentPlanner.errors++;
          currentPlanner.failedTools.push(call.name);
        }
        if (durationMs !== null) currentPlanner.toolMs = Math.max(currentPlanner.toolMs, durationMs);
      }
      const cTool = cycleTools.get(call.name) ?? { name: call.name, calls: 0, tokens: 0, errors: 0 };
      cTool.calls += 1;
      cTool.tokens += tokens;
      if (error) cTool.errors += 1;
      cycleTools.set(call.name, cTool);
      if (turnIndex > 0) {
        const ts = ensureTurn(turnIndex);
        ts.toolResultsTokens += tokens;
        const bt = ts.byTool.get(call.name) ?? { name: call.name, calls: 0, tokens: 0, errors: 0 };
        bt.calls += 1;
        bt.tokens += tokens;
        if (error) bt.errors += 1;
        ts.byTool.set(call.name, bt);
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
      const sToks = estimateTextTokens(sysText);
      if (turnIndex > 0) ensureTurn(turnIndex).systemTokens += sToks;
      const sysItem = { kind: 'system', tool: null, label: '', stepIndex, callStepIndex: null, tokens: sToks };
      hogItems.push(sysItem);
      unattached.push(sysItem);
    }
  }

  const contextItemsTokens = hogItems.reduce((a, it) => a + it.tokens, 0);
  const hogs = hogItems
    .filter((it) => it.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, MAX_HOGS);

  const turnStats = [...turnStatsMap.values()].map((ts) => ({
    turnIndex: ts.turnIndex,
    userTokens: ts.userTokens,
    assistantTokens: ts.assistantTokens,
    thinkingTokens: ts.thinkingTokens,
    systemTokens: ts.systemTokens,
    toolResultsTokens: ts.toolResultsTokens,
    compactedInTurn: ts.compactedInTurn,
    byTool: [...ts.byTool.values()].sort((a, b) => b.tokens - a.tokens),
  }));
  const cycleToolsList = [...cycleTools.values()].sort((a, b) => b.tokens - a.tokens);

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
    turnStats,
    cycleTools: cycleToolsList,
  };
  if (insightsCache.size >= MAX_CACHE_ENTRIES) insightsCache.delete(insightsCache.keys().next().value);
  insightsCache.set(resolved.path, { mtimeMs: stats.mtimeMs, size: stats.size, value });
  return value;
}

/**
 * Extract verbatim handoff material strictly on demand (never cached in memory or written to disk).
 */
export function readConversationHandoff(transcriptPath) {
  const resolved = resolveSource(transcriptPath);
  if (!resolved) return null;
  let stats;
  try {
    stats = statSync(resolved.path);
  } catch {
    return null;
  }
  if (stats.size > MAX_FILE_BYTES) return null;

  let raw;
  try {
    raw = readFileSync(resolved.path, 'utf8');
  } catch {
    return null;
  }

  let turnIndex = 0;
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
      lastCheckpointSummary = content.slice(0, 6000);
      continue;
    }

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      turnIndex++;
      const match = USER_REQUEST_RE.exec(content);
      const text = (match ? match[1] : content).trim();
      if (text && !/^\/compact\b/i.test(text)) {
        requests.push({ stepIndex, createdAtMs, turnIndex, text: text.slice(0, MAX_REQUEST_CHARS) });
        if (requests.length > MAX_REQUESTS) requests.shift();
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const tc of calls) {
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
      }
      if (content.trim()) lastAssistantText = content.slice(0, 4000);
    }
  }

  return {
    source: resolved.source,
    handoff: {
      requests,
      filesEdited: [...filesEdited.entries()].sort((a, b) => b[1] - a[1]),
      filesRead: [...filesRead.entries()].sort((a, b) => b[1] - a[1]),
      commands,
      lastAssistantText,
      lastCheckpointSummary,
    },
  };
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

function buildRawHandoffMarkdown(sourceData, metrics, { zh = true, title = null } = {}) {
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
  const h = sourceData?.handoff ?? sourceData ?? { requests: [], filesEdited: [], filesRead: [], commands: [], lastAssistantText: '', lastCheckpointSummary: '' };
  const requests = Array.isArray(h.requests) ? h.requests : [];
  const filesEdited = Array.isArray(h.filesEdited) ? h.filesEdited : [];
  const filesRead = Array.isArray(h.filesRead) ? h.filesRead : [];
  const commands = Array.isArray(h.commands) ? h.commands : [];
  const lastAssistantText = typeof h.lastAssistantText === 'string' ? h.lastAssistantText : '';
  const lastCheckpointSummary = typeof h.lastCheckpointSummary === 'string' ? h.lastCheckpointSummary : '';

  const ctx = metrics?.context ?? {};
  const lines = [];
  lines.push(`# ${L.head}${title ? ` · ${title}` : ''}`, '');
  lines.push(`- ${L.conv}: \`${metrics?.conversationId ?? '-'}\``);
  if (metrics?.model?.name) lines.push(`- ${L.model}: ${metrics.model.name}`);
  if (ctx.totalTokens) lines.push(`- ${L.context}: ${Math.round(ctx.usedTokens || 0).toLocaleString('en-US')} / ${Math.round(ctx.totalTokens).toLocaleString('en-US')} (${Number(ctx.usedPercent || 0).toFixed(1)}%)`);
  if (metrics?.sessionTotals) lines.push(`- ${L.calls}: ${metrics.sessionTotals.plannerSteps} · ${L.compactions}: ${metrics.compaction?.count ?? 0}`);
  lines.push('');

  const reqs = requests.slice(-12);
  lines.push(`## ${L.requests}`, '');
  if (requests.length > reqs.length) lines.push(`> ${L.more.replace('{n}', String(requests.length - reqs.length))}`, '');
  if (!reqs.length) lines.push(L.none);
  reqs.forEach((r, i) => {
    const when = r.createdAtMs ? new Date(r.createdAtMs).toISOString().slice(5, 16).replace('T', ' ') : '';
    const text = r.text.length > 800 ? `${r.text.slice(0, 800)}…` : r.text;
    lines.push(`${i + 1}. ${when ? `[${when}] ` : ''}${text.replace(/\n+/g, '\n   ')}`);
  });
  lines.push('');

  const constraints = extractConstraints(requests);
  if (constraints.length) {
    lines.push(`## ${L.constraints}`, '');
    for (const c of constraints) lines.push(`- ${c}`);
    lines.push('');
  }

  if (filesEdited.length || filesRead.length) {
    lines.push(`## ${L.files}`, '');
    if (filesEdited.length) lines.push(`**${L.edited}**`, ...filesEdited.slice(0, 15).map(([p, n]) => `- \`${p}\`${n > 1 ? ` ×${n}` : ''}`), '');
    if (filesRead.length) lines.push(`**${L.read}**`, ...filesRead.slice(0, 10).map(([p, n]) => `- \`${p}\`${n > 1 ? ` ×${n}` : ''}`), '');
  }

  if (commands.length) {
    lines.push(`## ${L.commands}`, '');
    for (const c of commands.slice(-8)) lines.push(`- ${c.summary ? `${c.summary}: ` : ''}\`${c.command.replace(/`/g, "'")}\``);
    lines.push('');
  }

  if (lastCheckpointSummary) {
    const excerpt = lastCheckpointSummary.length > 2500 ? `${lastCheckpointSummary.slice(0, 2500)}…` : lastCheckpointSummary;
    lines.push(`## ${L.summary}`, '', '```text', fence(excerpt), '```', '');
  }

  if (lastAssistantText) {
    const excerpt = lastAssistantText.length > 1500 ? `${lastAssistantText.slice(0, 1500)}…` : lastAssistantText;
    lines.push(`## ${L.lastReply}`, '', '```text', fence(excerpt), '```', '');
  }

  lines.push(`## ${L.next}`, '', L.nextBody, '');
  return lines.join('\n');
}

/**
 * Attribute measured per-turn context growth (`+Δ tokens`) to user messages, assistant replies,
 * system notices, and individual tool names, plus rank the top context-consuming tools in the
 * current compaction cycle.
 */
export function buildContextGrowthAttribution(insights, steps = [], checkpoints = []) {
  if (!insights) return null;
  const turnMap = new Map((insights.turnStats || []).map((t) => [t.turnIndex, t]));
  const cpIdxs = (checkpoints || []).map((c) => c.stepIndex);

  // Group planner steps by turnIndex to measure exact context delta per turn.
  const stepsByTurn = new Map();
  for (const s of steps || []) {
    const ti = s.turnIndex || 0;
    if (ti <= 0) continue;
    const arr = stepsByTurn.get(ti) ?? [];
    arr.push(s);
    stepsByTurn.set(ti, arr);
  }

  const orderedTurns = [...stepsByTurn.keys()].sort((a, b) => a - b);
  let prevEndContext = 0;
  let prevStepIndex = -1;
  const turns = [];

  for (const ti of orderedTurns) {
    const turnSteps = stepsByTurn.get(ti);
    const firstStep = turnSteps[0];
    const lastStep = turnSteps[turnSteps.length - 1];
    const endContext = lastStep.contextTokens ?? 0;
    const compactedBetween = prevStepIndex >= 0 && cpIdxs.some((cp) => cp > prevStepIndex && cp <= lastStep.stepIndex);
    const est = turnMap.get(ti);
    const compacted = Boolean(compactedBetween || est?.compactedInTurn);
    const deltaTokens = compacted
      ? endContext - prevEndContext
      : (prevEndContext > 0 ? endContext - prevEndContext : endContext);

    const estUser = est?.userTokens || 0;
    const estAssistant = est?.assistantTokens || 0;
    const estTools = est?.toolResultsTokens || 0;
    const estSystem = est?.systemTokens || 0;
    const estSum = estUser + estAssistant + estTools + estSystem;
    const positiveDelta = Math.max(0, deltaTokens);
    // Scale estimated components gently when they overshoot measured positive growth.
    const scale = positiveDelta > 0 && estSum > positiveDelta ? positiveDelta / estSum : 1;

    const topTools = (est?.byTool || [])
      .filter((bt) => bt.tokens > 0 || bt.calls > 0)
      .slice(0, 5)
      .map((bt) => {
        const scaled = Math.round(bt.tokens * scale);
        return {
          name: bt.name,
          calls: bt.calls,
          errors: bt.errors,
          tokens: scaled,
          sharePercent: positiveDelta > 0 ? Number(Math.min(100, (scaled / positiveDelta) * 100).toFixed(1)) : 0,
        };
      });

    turns.push({
      turnIndex: ti,
      calls: turnSteps.length,
      startStepIndex: firstStep.stepIndex,
      endStepIndex: lastStep.stepIndex,
      startContextTokens: prevEndContext,
      endContextTokens: endContext,
      deltaTokens,
      compacted,
      breakdown: {
        user: Math.round(estUser * scale),
        assistant: Math.round(estAssistant * scale),
        toolResults: Math.round(estTools * scale),
        system: Math.round(estSystem * scale),
      },
      topTools,
    });

    prevEndContext = endContext;
    prevStepIndex = lastStep.stepIndex;
  }

  const cycleTools = insights.cycleTools || [];
  const totalCycleToolTokens = cycleTools.reduce((a, it) => a + it.tokens, 0);
  const topTools = cycleTools.slice(0, 12).map((it) => ({
    name: it.name,
    calls: it.calls,
    errors: it.errors,
    tokens: it.tokens,
    avgTokens: it.calls > 0 ? Math.round(it.tokens / it.calls) : 0,
    sharePercent: totalCycleToolTokens > 0 ? Number(((it.tokens / totalCycleToolTokens) * 100).toFixed(1)) : 0,
  }));

  return {
    turns: turns.slice(-40),
    topTools,
    cycleToolTokens: totalCycleToolTokens,
  };
}

const REDACTION_ID_RE = /^[scp]_[a-f0-9]{16}$/;

/**
 * Build a handoff brief with automatic redaction (secrets, sensitive command args, absolute paths).
 * Pass `restoreIds` only when the user explicitly requests restoring specific content-addressed IDs;
 * pass `expectedRevision` to detect stale previews when new messages shift the brief.
 */
export function buildHandoffBrief(
  sourceData,
  metrics,
  {
    zh = true,
    title = null,
    redact = true,
    restoreIds = null,
    expectedRevision = null,
    privacyMode = false,
    includeSegments = false,
  } = {}
) {
  const raw = buildRawHandoffMarkdown(sourceData, metrics, { zh, title });
  const validRestoreSet = !privacyMode && (Array.isArray(restoreIds) || restoreIds instanceof Set)
    ? new Set([...restoreIds].filter((id) => typeof id === 'string' && REDACTION_ID_RE.test(id)))
    : null;
  const analyzed = redactHandoffText(raw, {
    restoreIds: redact ? validRestoreSet : null,
    privacyMode,
  });
  if (typeof expectedRevision === 'string' && expectedRevision && expectedRevision !== analyzed.revision) {
    return {
      stale: true,
      revision: analyzed.revision,
      markdown: analyzed.markdown,
      redactedByDefault: true,
      restoredIds: [],
      redaction: analyzed.redaction,
    };
  }
  const validItemIds = new Set(analyzed.redaction.items.map((it) => it.id));
  const restoredIds = validRestoreSet
    ? [...validRestoreSet].filter((id) => validItemIds.has(id))
    : [];

  return {
    stale: false,
    revision: analyzed.revision,
    markdown: redact ? analyzed.markdown : raw,
    redactedByDefault: Boolean(redact),
    restoredIds,
    redaction: analyzed.redaction,
    ...(includeSegments ? { segments: analyzed.segments } : {}),
  };
}

/**
 * Build a Markdown handoff brief (auto-redacted by default; pass `{ redact: false }` for raw).
 */
export function buildHandoffMarkdown(sourceData, metrics, { zh = true, title = null, redact = true, restoreIds = null } = {}) {
  return buildHandoffBrief(sourceData, metrics, { zh, title, redact, restoreIds }).markdown;
}

export function clearInsightsCache() {
  insightsCache.clear();
}
