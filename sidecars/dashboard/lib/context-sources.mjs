/**
 * Turn-0 context sources: rules, skill index and MCP tool schemas that Antigravity places in the
 * system prompt. Discovered from the documented customization locations only:
 *
 * - global: `~/.gemini/config/` (GEMINI.md, AGENTS.md, rules/, skills/, plugins/<p>/skills|rules)
 * - built-in skills: `<appData>/builtin/skills/<name>/SKILL.md`
 * - MCP tool schemas: `<appData>/mcp/<server>/*.json`
 * - workspace (folders reported by the official `sidecar.getWorkspaceUris()`): GEMINI.md,
 *   AGENTS.md, `.agents|.agent|_agents|_agent/{rules,skills}` walking up to the repository root
 *
 * Only names and token estimates leave this module; file contents are never returned or stored.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { estimateTextTokens } from './composition.mjs';
import { resolveAppDataDir } from './paths.mjs';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENTRIES_PER_DIR = 200;
const MAX_WORKSPACES = 4;
const MAX_WALK_UP = 6;
const CACHE_TTL_MS = 30_000;
const AGENT_DIRS = ['.agents', '.agent', '_agents', '_agent'];
const RULE_FILES = ['GEMINI.md', 'AGENTS.md'];
// Per-entry overhead of the skill index line / MCP tool name listing.
const SKILL_ENTRY_OVERHEAD = 18;
const MCP_NAME_TOKENS = 14;

const cache = new Map();

function readSmallText(path) {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function listDir(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).slice(0, MAX_ENTRIES_PER_DIR);
  } catch {
    return [];
  }
}

/** Minimal YAML front matter reader for `name`, `description`, `trigger`. */
export function parseFrontMatter(text) {
  if (typeof text !== 'string' || !text.startsWith('---')) return { data: {}, body: text || '' };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { data: {}, body: text };
  const block = text.slice(3, end);
  const data = {};
  let currentKey = null;
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) {
      currentKey = m[1];
      data[currentKey] = m[2].replace(/^["'>|-]+\s*|["']$/g, '').trim();
    } else if (currentKey && /^\s+\S/.test(line)) {
      data[currentKey] = `${data[currentKey]} ${line.trim()}`.trim();
    }
  }
  return { data, body: text.slice(end + 4) };
}

function ruleEntry(path, scope) {
  const text = readSmallText(path);
  if (text === null) return null;
  const { data, body } = parseFrontMatter(text);
  const trigger = String(data.trigger || 'always_on').toLowerCase();
  const fullTokens = estimateTextTokens(body);
  let tokens = fullTokens;
  if (trigger === 'model_decision') tokens = estimateTextTokens(data.description || '') + SKILL_ENTRY_OVERHEAD;
  else if (trigger !== 'always_on') tokens = 0; // glob / manual rules are only loaded on demand
  return { name: basename(path), scope, trigger, tokens, fullTokens };
}

function skillEntry(skillMdPath, scope) {
  const text = readSmallText(skillMdPath);
  if (text === null) return null;
  const { data, body } = parseFrontMatter(text);
  const name = data.name || basename(dirname(skillMdPath));
  const indexTokens = estimateTextTokens(`${name} ${data.description || ''} ${skillMdPath}`) + SKILL_ENTRY_OVERHEAD;
  return { name: String(name).slice(0, 64), scope, tokens: indexTokens, fullTokens: estimateTextTokens(body) };
}

function collectSkills(skillsDir, scope, out) {
  for (const entry of listDir(skillsDir)) {
    if (!entry.isDirectory()) continue;
    const item = skillEntry(join(skillsDir, entry.name, 'SKILL.md'), scope);
    if (item) out.push(item);
  }
}

function collectRules(rulesDir, scope, out) {
  for (const entry of listDir(rulesDir)) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const item = ruleEntry(join(rulesDir, entry.name), scope);
    if (item) out.push(item);
  }
}

/** Accept `file://` URIs or absolute paths of existing directories only. */
export function normalizeWorkspacePaths(input) {
  const list = Array.isArray(input) ? input : (typeof input === 'string' && input ? input.split('\n') : []);
  const out = [];
  for (const raw of list.slice(0, MAX_WORKSPACES)) {
    if (typeof raw !== 'string' || raw.length > 1024) continue;
    let p = raw.trim();
    if (p.startsWith('file://')) {
      try {
        p = decodeURIComponent(new URL(p).pathname);
      } catch {
        continue;
      }
    }
    if (!p || !isAbsolute(p) || /[\u0000]/.test(p)) continue;
    try {
      const real = realpathSync(p);
      if (statSync(real).isDirectory() && !out.includes(real)) out.push(real);
    } catch {
      // ignore non-existent paths
    }
  }
  return out;
}

function workspaceChain(dir) {
  const chain = [];
  let cursor = dir;
  for (let i = 0; i < MAX_WALK_UP && cursor; i++) {
    chain.push(cursor);
    if (existsSync(join(cursor, '.git'))) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return chain;
}

function sum(items) {
  return items.reduce((a, it) => a + (it.tokens || 0), 0);
}

/**
 * Scan rules / skills / MCP sources. Cached for 30s per workspace set.
 */
export function scanContextSources({ env = process.env, workspacePaths = [], nowMs = Date.now() } = {}) {
  const workspaces = normalizeWorkspacePaths(workspacePaths);
  const key = workspaces.join('\n');
  const hit = cache.get(key);
  if (hit && nowMs - hit.at < CACHE_TTL_MS) return hit.value;

  const appData = resolveAppDataDir(env);
  const configDir = resolve(appData, '..', 'config');
  const rules = [];
  const skills = [];

  for (const name of RULE_FILES) {
    const item = ruleEntry(join(configDir, name), 'global');
    if (item) rules.push(item);
  }
  collectRules(join(configDir, 'rules'), 'global', rules);
  collectSkills(join(configDir, 'skills'), 'global', skills);
  for (const plugin of listDir(join(configDir, 'plugins'))) {
    if (!plugin.isDirectory()) continue;
    collectSkills(join(configDir, 'plugins', plugin.name, 'skills'), 'plugin', skills);
    collectRules(join(configDir, 'plugins', plugin.name, 'rules'), 'plugin', rules);
  }
  collectSkills(join(appData, 'builtin', 'skills'), 'builtin', skills);

  const seen = new Set();
  for (const ws of workspaces) {
    for (const dir of workspaceChain(ws)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      for (const name of RULE_FILES) {
        const item = ruleEntry(join(dir, name), 'workspace');
        if (item) rules.push(item);
      }
      for (const agentDir of AGENT_DIRS) {
        collectRules(join(dir, agentDir, 'rules'), 'workspace', rules);
        collectSkills(join(dir, agentDir, 'skills'), 'workspace', skills);
      }
    }
  }

  // Later (higher-priority) skills with the same name override earlier ones.
  const skillByName = new Map();
  for (const s of skills) skillByName.set(s.name, s);
  const uniqueSkills = [...skillByName.values()];

  const mcpServers = [];
  for (const server of listDir(join(appData, 'mcp'))) {
    if (!server.isDirectory()) continue;
    const dir = join(appData, 'mcp', server.name);
    let tools = 0;
    let schemaTokens = 0;
    for (const f of listDir(dir)) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const text = readSmallText(join(dir, f.name));
      if (text === null) continue;
      tools++;
      schemaTokens += estimateTextTokens(text);
    }
    const instructions = readSmallText(join(dir, 'instructions.md'));
    mcpServers.push({
      name: server.name.slice(0, 64),
      tools,
      schemaTokens,
      // Lazy MCP tools only list their names in the prompt; the schema is read on demand.
      tokens: tools * MCP_NAME_TOKENS + (instructions ? estimateTextTokens(instructions) : 0),
    });
  }

  const value = {
    workspaceCount: workspaces.length,
    rules: rules.map((r) => ({ name: r.name, scope: r.scope, trigger: r.trigger, tokens: r.tokens })),
    skills: {
      count: uniqueSkills.length,
      tokens: sum(uniqueSkills),
      byScope: ['builtin', 'plugin', 'global', 'workspace'].map((scope) => {
        const list = uniqueSkills.filter((s) => s.scope === scope);
        return { scope, count: list.length, tokens: sum(list) };
      }).filter((s) => s.count > 0),
    },
    mcp: {
      servers: mcpServers,
      tools: mcpServers.reduce((a, s) => a + s.tools, 0),
      tokens: sum(mcpServers),
      schemaTokens: mcpServers.reduce((a, s) => a + s.schemaTokens, 0),
    },
    totals: {
      rules: sum(rules),
      skills: sum(uniqueSkills),
      mcp: sum(mcpServers),
    },
  };
  if (cache.size > 16) cache.clear();
  cache.set(key, { at: nowMs, value });
  return value;
}

/**
 * Split the composition residual (`systemAndTools`) into rules / skill index / MCP / the rest
 * (system prompt + built-in tool schemas). Known parts are scaled down if they exceed the residual.
 */
export function splitResidual(residualTokens, sources) {
  const residual = Math.max(0, Math.round(residualTokens || 0));
  if (!sources || residual <= 0) return null;
  const known = {
    rules: sources.totals.rules,
    skills: sources.totals.skills,
    mcp: sources.totals.mcp,
  };
  const knownSum = known.rules + known.skills + known.mcp;
  const factor = knownSum > residual ? residual / knownSum : 1;
  const parts = Object.entries(known).map(([key, tokens]) => ({ key, tokens: Math.round(tokens * factor) }));
  const used = parts.reduce((a, p) => a + p.tokens, 0);
  parts.push({ key: 'systemPrompt', tokens: Math.max(0, residual - used) });
  return {
    scaled: factor < 1,
    parts: parts.map((p) => ({ ...p, percent: Number(((p.tokens / residual) * 100).toFixed(1)) })),
  };
}

export function clearContextSourcesCache() {
  cache.clear();
}
