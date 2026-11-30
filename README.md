# AGY Context Monitor

Clean, zero-dependency, maintainable context-window and observed TPS monitor plugin for Google Antigravity 2.x.

## Design Philosophy (Official Contract Only)

Unlike DOM-injection or internal Language Server RPC probing tools (`app.asar` patching / `DevToolsActivePort` / undocumented gRPC endpoints), **AGY Context Monitor** uses exclusively documented Antigravity 2.x plugin interfaces:

1. **Plugin, Dual-Entry Sidecar UI & Bundled Skill** (`plugin.json` + `sidecars/dashboard/sidecar.json` + `skills/context-monitor/SKILL.md` + `sidecar_sdk`):
   Renders in both Antigravity's native auxiliary side pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE` at `/`) and full-page sidebar view (`SIDECAR_UI_ENTRYPOINT_SIDEBAR` at `/full`), supports one-click conversation jump (`window.sidecar.ui.toggleConversation`), and ships a native `context-monitor` skill backing its `suggestedPrompts`. The dashboard does not expose agent send-message or new-conversation APIs. `allows_user_interactions: false` is an agent setting, not a filesystem read-only sandbox: the Node process reads transcripts and writes its own plugin data.
2. **Multi-Surface Session Transcript Telemetry** (`~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain/<conversationId>/.system_generated/logs/transcript.jsonl`):
   Reads documented token accounting (`input_tokens`, `cache_read_tokens`, `output_tokens`), step status, `CHECKPOINT` compaction summaries, tool call counts, `<USER_SETTINGS_CHANGE>` model switches, and subagent/swarm `sender=<uuid>` parent links across Desktop, IDE, and CLI surfaces.
   - `contextUsedTokens = input_tokens + cache_read_tokens + output_tokens` (uncached input + cached prompt prefix + retained step output)
   - `cacheHitRate = cache_read_tokens / (input_tokens + cache_read_tokens)`
   - **Effective Window Calibration vs. Nominal Spec**: Official model specs (e.g., `1M` for Gemini 4 / Claude 5.5) exceed Antigravity's host compaction ceilings (`256K` = `262,144` for Gemini 4 Hydrogen/Carbon/Flash, `128K` = `131,072` for Gemini 4 Argon/GPT-OSS 120B, `200K` for Claude). `Auto` mode calibrates against Antigravity host effective windows and learns from real `CHECKPOINT` compaction triggers while displaying the upstream nominal spec separately.
3. **Lifecycle Hooks & Zero-Token Chat Hints** (`hooks.json` -> `hooks/run-hook.sh` -> `hooks/record-timing.mjs`):
   - Records lightweight invocation timestamps (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) plus sanitized workspace folder basenames (`ws`) into `plugin_data/agy-context-monitor/timings/<conversationId>.jsonl`.
   - Injects 0-model-token inline UI pills (`systemMessage: ""` + `metadata.user_markdown`) on `SessionStart` (`📊 [Context & TPS](sidecar://agy-context-monitor/dashboard/)`) and once per compaction cycle when context reaches >=85% (both toggleable in dashboard settings).

> **Note on Timing, Cost & Privacy Scope**
> - Observed TPS reflects end-to-end step generation speed (`output_tokens / elapsedSec`), including model reasoning/TTFT when included in the invocation step duration.
> - USD cost & prompt-cache savings are reference estimates based on public per-million-token API pricing tiers; account-level 5h/weekly quota bars are intentionally omitted because Antigravity does not expose a documented billing quota API.
> - Full prompts and thinking text are read transiently while parsing local transcripts; they are not intentionally persisted in the derived cache or hook logs. Stored telemetry includes conversation IDs, model names, timestamps, usage counts and workspace folder basenames, which can still be sensitive.
> - Conversation titles are **off by default**. Enabling “Conversation titles” in dashboard settings follows Antigravity's own conversation titles (including renames) via the documented local `ConversationService/ListConversations` endpoint, falling back to the first 28 characters of the first user message offline/standalone. Titles remain in process memory and are not written to the usage cache.
> - Model changes are parsed only from bounded (≤512 chars) `USER_SETTINGS_CHANGE` blocks outside `USER_REQUEST`, with recognized model-name formats (any short Gemini codename such as Hydrogen / Carbon / Argon / Neon, Claude, GPT and o-series). A first selection (`from None to X`) is recorded with no previous model. Unwrapped legacy prose and unknown custom display names are ignored; hook model IDs remain a fallback. Text-only transcript metadata is not cryptographic proof of which model ran.

## Security and access

- All telemetry reads and preference writes require an `X-Sidecar-Token` header. Managed sidecars require Antigravity's `ANTIGRAVITY_SIDECAR_UI_TOKEN` and fail closed if it is absent. The plugin guards GET APIs as well as POST APIs, independently of the SDK's defaults.
- Standalone mode binds only to `127.0.0.1`, generates a new 256-bit token at startup, and prints the complete dashboard link. Open that full link, including `#token=…`. The browser removes the fragment and keeps the credential in per-tab session storage for reloads. Restarting the server invalidates old links. The token is not embedded in public HTML/JavaScript or API query parameters; treat the terminal link as a credential.
- Standalone requests validate `Host`, `Origin` when present, and cross-site Fetch Metadata. Managed API authentication uses the host token so authenticated host gateways remain compatible. Preference updates require a JSON object and are limited to 16 KiB of request-body bytes in both modes. Errors return generic messages without local paths or stack traces.
- Plugin data uses a dedicated directory with an ownership marker, mode `0700`, and new JSON/timing files use `0600`. Existing standard `plugin_data/agy-context-monitor` directories containing only recognized legacy files are adopted automatically on the next write. Custom `PLUGIN_DATA` directories must be empty on first use or already marked as owned.
- `uninstall --purge-data` checks the marker and rejects symlinked or protected directories **before removing the installation**. Unmarked legacy data must first be initialized by running this version; otherwise uninstall without `--purge-data` retains it. The previous derived usage-cache format is rebuilt on the next telemetry query.

These controls protect the dashboard's HTTP boundary and accidental cleanup. They do not isolate it from other code running with your macOS user permissions, and the raw Antigravity transcripts remain outside this plugin's storage.

## What the dashboard shows (and how it decides)

| Feature | Behaviour |
|---|---|
| **Overview & Context Ring** | Pressure-graded donut gauge (`<65%` healthy · `65–79%` elevated · `≥80%` high · `>100%` overflow), 4 live KPI tiles (speed sparkline, prompt cache + live 5-min TTL countdown, session usage/cost, compactions), and speed trend chart with axes & hover tooltips. |
| **Context Composition** | Estimates current context split since the latest `CHECKPOINT` across user messages, assistant replies, current-turn thinking, tool calls, tool results, system messages, compaction summary, and residual system/tool/MCP overhead; switchable between stacked bar and 100-cell grid. |
| **Model & Window Calibration** | Uses per-step `PLANNER_RESPONSE.model` first, falling back to `Model Selection` switches, prettified hook ids, and global selection timeline. `Auto` mode calibrates from real `CHECKPOINT` triggers and cross-session `observed-floor` ceilings when a model runs past a nominal host limit without compacting. |
| **Calls Tab** | Sortable, filterable (`All` / `Tools` / `Cache bust` / `Slow` / `Low cache`) model-call table with sticky headers, turn separators, highlighted auto/manual compaction rows, per-step model and estimated USD cost. |
| **Sessions & Subagents** | Dedicated **Sessions** tab (filter Mine / Subagents / All, sort by recency / context % / tokens / cost) plus a live **Subagents / Swarm** member panel on Overview with per-member cost share, inspect, and `↗ Open` jump. |
| **Usage Analytics & Export** | Range selector (`Today` hourly, `7d`, `14d`, `30d`, `90d`), stacked bar chart with **Linear / Log** scale and optional cache-reads series, 26-week calendar heatmap, Model / Project / Session / Client rankings, and one-click **Markdown** copy + **CSV** downloads. |
| **Context Insight & Handoff (1.4)** | **This turn** strip (calls, tools, context growth, output, visible-thinking share, time, cost); composition residual split into **rules / skill index / MCP tool names / system prompt** from documented customization locations (`~/.gemini/config`, built-in skills, `<appData>/mcp`, workspace `.agents/` via `sidecar.getWorkspaceUris()`); **Context hogs** (largest items since the last compaction, click to locate); one-click **Handoff brief** (verbatim requests, extracted constraints, touched files, recent commands, last summary) generated on demand and never stored. |
| **Call Diagnostics (1.4)** | **Context growth** sawtooth chart with compaction drops, window line, cache-bust and tool-failure markers; search by `#step` / tool / model; new **Failed** (non-zero exit / step errors) and **Cold start** (idle ≥5 min) filters; per-call tool names, result size and thinking in tooltips; **Tools** ranking (calls, failures, result size, average / max wall time). |
| **Analytics (1.4)** | Period paging `‹ ›` for every range, **stack by model** toggle, display **currency** (USD / CNY / EUR / JPY / GBP / HKD, custom rate) and **K/M vs 万/亿** units, and an opt-out **token ledger** that keeps daily token counts (no content) of deleted conversations so totals do not shrink. |
| **Settings & Full-Page View** | Dedicated Settings panel (language, Host/Light/Dark theme, S/M/L text size, chart scale, per-model window override, in-chat 0-token hint toggles, opt-in titles) and responsive wide-screen layout at `/full`. |

## Directory Layout

```text
agy-context-monitor/
├── plugin.json                      # Antigravity plugin manifest
├── hooks.json                       # SessionStart, PreInvocation, PostInvocation, Stop hooks
├── assets/logo.svg                  # Transparent light/dark adaptive plugin icon
├── hooks/
│   ├── run-hook.sh                  # Portable macOS/Unix Node locator with fail-safe JSON output
│   └── record-timing.mjs            # Fail-safe timestamp recorder + 0-token user_markdown pills
├── skills/context-monitor/
│   ├── SKILL.md                     # Native skill backing suggestedPrompts & telemetry queries
│   └── scripts/query.mjs            # Direct CLI query helper over calibrated metrics/rollup
├── sidecars/dashboard/
│   ├── sidecar.json                 # Dual-entry Aux-pane (`/`) + Sidebar (`/full`) registration
│   ├── main.mjs                     # SidecarApp / 127.0.0.1 standalone server
│   ├── lib/
│   │   ├── paths.mjs                # Multi-surface AppData / workspace sanitizer / UUID validation
│   │   ├── models.mjs               # Model capacity rules, pricing tiers, switch parser
│   │   ├── transcript.mjs           # Mtime/size cached JSONL parser & hook pairing
│   │   ├── composition.mjs          # Transient context composition estimator (no text retained)
│   │   ├── insights.mjs             # Tool ranking, hogs, thinking estimate, on-demand handoff brief
│   │   ├── context-sources.mjs      # Rules / skill index / MCP schema token scan (names + counts only)
│   │   ├── metrics.mjs              # Context, cache bust, cost, subagent & TPS metrics
│   │   ├── usage-rollup.mjs         # Incremental UTC+8 range, hourly, heatmap & ranking rollup
│   │   ├── preferences.mjs          # Persisted theme, font, scale, currency, units, ledger & hints (v6)
│   │   ├── http-security.mjs        # Token auth, Host/Origin/Fetch-Metadata & body bounds
│   │   └── storage.mjs              # Private 0700/0600 directory marker & symlink guards
│   └── public/                      # CSP-strict zero-dependency modular web dashboard (`js/*`)
├── scripts/install.mjs              # Install / uninstall / status utility
└── tests/                           # Node native test runner suite
```

## Commands

```bash
# Clone & install into Antigravity (~/.gemini/config/plugins/agy-context-monitor)
git clone https://github.com/RaDiAlien/agy-context-monitor.git
cd agy-context-monitor
npm run install-plugin

# Run unit & integration tests
npm test

# Check install status
npm run status

# Uninstall plugin (add -- --purge-data to also delete plugin_data)
npm run uninstall-plugin

# Run standalone dashboard; open the complete token-bearing link printed in the terminal
npm start
```

## Changelog

### 1.5.3
- Declutter: folded Usage KPI secondary lines (per-day average, call count, cache hit rate, cache savings) into each tile's hover tooltip, and moved the Overview auto-compaction forecast into the context percentage ring hover tooltip.

### 1.5.2
- Layout & geometry polish:
  - Compacted the 4 KPI tiles (Overview & Usage) into a single horizontal 4-column row, moving live prompt-cache TTL, call/thinking share, and subagent counts into their respective hover tooltips.
  - Removed the redundant `Estimate` chip from `Context composition` (folded into the title tooltip), kept the `Context growth` chart visible when switching to the `Tools` ranking view, and removed the redundant Calls summary line.
  - Unified all filter chips, window presets, and Usage chart controls to crisp `4px` corners and matched `28px` heights; prevented trailing X-axis date collisions on stacked bar charts.
- Fix: eliminated upward scroll jumps when clicking buttons or switches across Settings, Overview, Calls, and Usage via atomic `DocumentFragment` + `replaceChildren` mounting, `overflow-anchor: none`, and synchronous scroll/table-scroll preservation across re-renders.

### 1.5.1
- Declutter & minimal hierarchy:
  - Conversation selector options now show only title and relative time.
  - Hero card displays unboxed inline window metadata in `K / M` units (`Measured 512K · Spec 1M`), moves workspace folder info into the session-title hover tooltip, softens the `Generate handoff brief` button to a calm neutral outlined style, and removes the redundant speed sparkline from the KPI sheet.
  - Moved static explanatory footers and setting hints across Overview, Calls, Sessions, Usage, Settings, and Handoff modal into hover tooltips on their card titles / setting labels.

### 1.5.0
- Visual redesign to authentic **Material Design 2** (zero dependencies):
  - Full-bleed sticky App Bar with borderless circular state-layer icon buttons and flat MD2 underline primary tabs (fixed-width left-aligned on `/full`, full-width on narrow side panes).
  - MD2 Light (`#F8F9FA` canvas, `#FFFFFF` paper sheets, `#DADCE0` hairlines, Google Blue `#1A73E8`, 1dp/2dp/24dp elevation) and Dark (`#121212` canvas, `#1E1E1E / #242424 / #2C2C2C` elevation overlays, desaturated 300-level accents `#8AB4F8` / `#81C995` / `#FDD663` / `#F28B82`) themes.
  - Unified 1px-divided MD2 scorecard sheets for KPI groups, MD2 Outlined Toggle Button Groups, classic MD2 track + elevated circular thumb switches, MD2 choice/filter chips, outlined buttons, and 24dp dialogs.
  - Replaced all UI emojis across views and dialogs with consistent 24dp Material Outlined inline SVG icons (`mdIcon`).

### 1.4.1
- UI: replace the sun-like topbar settings icon with a proper mechanical gear icon.
- UI: fold the standalone "Seamless handoff" card into a compact `Generate handoff brief` (`生成交接摘要`) button right inside the Overview context hero card (highlights subtly when context pressure rises).
- Typography: read host `--font-sans` / `--font-mono` variables injected via `theme-change` and add offline local-first font presets in Settings (`Auto` / `Geometric` Google Sans · Inter · Avenir Next / `Humanist` Anthropic Sans · Source Han · Sarasa / `System`), plus refined font weights and optical legibility.

### 1.4.0
- Context insight: "This turn" strip with visible-thinking share; composition residual split into rules / skill index / MCP / system prompt using only documented customization locations (names and token estimates only, no file contents returned); "Context hogs" card with click-to-locate.
- Seamless handoff: on-demand `/api/handoff` Markdown brief (verbatim user requests, constraint sentences, touched files, recent commands, last compaction summary, continuation prompt). Generated in memory and never written to disk.
- Call diagnostics: context-growth sawtooth chart, search box, `Failed` / `Cold start` filters, per-call tool names / result size / thinking, and a per-tool ranking view with wall time from tool result timestamps.
- Analytics: `‹ ›` period paging (`/api/history?offset=`), stack-by-model bars, display currency with custom rate, `万/亿` units, and an opt-out private token ledger for deleted conversations.
- Preferences v6: `currency`, `usdRate`, `numberStyle`, `keepLedger`.

### 1.3.2
- Fix: bundle modular frontend (`public/js/*.js`) into a single classic IIFE `public/app.js` via zero-dependency `npm run build-ui` instead of `<script type="module">`, fixing blank/uninitialized rendering inside Antigravity's native sidecar iframe.
- Fix: set default light CSS tokens on `:root`, support `oklch`/`lab` host theme polarity detection, and accept valid conversation IDs on `/_sidecar/get-conversation-metadata` when `ANTIGRAVITY_CONVERSATION_ID` is unset.

### 1.3.1
- Feature: conversation titles now follow Antigravity's actual sidebar titles (including custom renames) via the official local `product.v1.ConversationService/ListConversations` API (loopback-only, in-memory 10s cache, never written to disk), falling back to transcript first-message excerpts when offline/standalone.
- UI: show the active conversation title in the auto-follow selector, Overview hero, Sessions tab (with short ID + one-click "Show titles" button when off), subagent root labels, Usage session rankings, and Markdown export.

### 1.3.0
- UI redesign: modular zero-dependency dashboard (`Overview`, `Calls`, `Sessions`, `Usage`, `Settings`) with container-query responsive layouts for narrow side panes and wide `/full` sidebar views (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`).
- Overview: pressure-graded context ring (`<65%` / `65–79%` / `≥80%` / `>100%`), live 5-minute prompt-cache TTL countdown, estimated context composition breakdown (bar & 100-cell grid), subagent/swarm member panel, and axis-labeled speed trend chart with hover tooltips.
- Calls: sortable sticky table, filter chips (`Tools`, `Cache bust`, `Slow`, `Low cache`), turn dividers, highlighted compaction rows, per-step model and estimated cost.
- Usage: range switcher (`Today` hourly, `7d`, `14d`, `30d`, `90d`), stacked bar chart with **Linear / Log** scale and optional cache-reads series, 26-week calendar heatmap, Model / Project / Session / Client rankings, and Markdown / CSV export.
- Data accuracy: authoritative per-step `PLANNER_RESPONSE.model` parsing and cross-session `observed-floor` window calibration so models running past a nominal limit without compacting no longer falsely report 100% overflow.
- Preferences v5: persisted `theme` (`auto`/`light`/`dark`), `fontScale` (`sm`/`md`/`lg`), `chartScale` (`linear`/`log`), and `historyRange`.

### 1.2.2
- Fix: model-switch parsing dropped the first selection of every conversation (`from None to X`), so sessions without hook data showed as `Unknown`.
- Fix: real host switch events (~260 chars including the host's fixed guidance) exceeded the 256-char bound and were ignored; the bound is now 512.
- Fix: Gemini codenames outside the hard-coded list (e.g. `Gemini 4 Neon`) were rejected; any short alphabetic codename is now accepted in the bounded Gemini shape.
- Tests: fixtures now use the exact host block format; new transcript→rollup regression test.

### 1.2.1
- Security: sidecar token required on GET and POST APIs (fail closed); standalone per-start token with Host/Origin/Fetch-Metadata checks.
- Security: private plugin data directory (0700/0600) with ownership marker and symlink guards; safe `--purge-data`.
- Privacy: conversation titles are opt-in.
- Model-switch telemetry restricted to host `USER_SETTINGS_CHANGE` blocks outside `USER_REQUEST`.
