# dsh-tool-diet

**See which tools are eating your context window in DeepSeek Harness (DSH), then hide only the tool groups you do not need for the current session.**

English · [中文](README.zh-CN.md)

DSH sends tool definitions to the model on every request. When MCP servers and plugins add dozens or hundreds of tools, most of that schema text may be irrelevant to the task at hand. `dsh-tool-diet` gives you two small commands:

- `/tool-diet-check` — a read-only audit of tool groups, visible/hidden counts, token usage, and context structure.
- `/tool-diet <mode>` — hide the groups listed in a mode for the current session, or switch back to another mode.

It does **not** compress history, call a model, use a local model, or touch the network. It is a small, local, fail-open tool-surface switch.

---

## What it does

- **Tool audit**
  - Groups tools by your custom rules, automatic `mcp__<server>__` namespaces, and `ungrouped`.
  - Reports total, visible, hidden counts and token totals.
  - Uses exact per-tool token counts from DSH's session projection when available; otherwise marks numbers with `~` and estimates them.
  - Shows a context estimate (`system + tools + messages`) once a projection exists.
- **Configurable modes**
  - Define groups and modes in a JSON file.
  - A mode is simply a list of group IDs (with `*` wildcards) to hide.
  - The built-in `full` mode hides nothing and is the safe default.
- **Session-level switching**
  - `/tool-diet daily` hides the groups configured for `daily` in this session only.
  - The choice is remembered per session in a local state file.
  - `/tool-diet full` restores the complete tool surface.
- **Safe by construction**
  - Tools that do not match a configured/hidden group are never hidden.
  - Own tools and `run_code` are never hidden.
  - Subagent sessions are never modified.
  - Errors fail open: a failed restriction is logged and never crashes the agent loop.
  - Unloading the plugin or disposing an agent releases every restriction it created.

## What it does not do

- It does not summarize, truncate, fold, or delete conversation history. DSH owns history compaction.
- It does not choose models, switch models, or send requests.
- It does not automatically detect what kind of task you are doing in v1. You switch modes explicitly. This is intentional: silent keyword-based tool switching can break unrelated tasks.
- It does not hide tools registered directly by the current agent scope (DSH only allows restricting inherited tools), nor `run_code`; the audit will still show such tools as visible.
- Token totals marked `~` are estimates, not billing-grade counts.

## Requirements and compatibility

- Node.js 20+ (only needed to run the tests; DSH brings its own runtime).
- DSH core with the modern scoped tools API: `ctx.tools.names(scope)`, `visible(scope)`, `getAll(scope)`, `restrict({ deny })`.
  - Verified against DSH **0.3.0-rc.2** (desktop core) and **0.3.0-rc.4**.
  - Read-only fallbacks for older `tools.schemas()` / `tools.view()` hosts are included.
- This is an unofficial community plugin and is not affiliated with DeepSeek. DSH plugin internals can change; if an API disappears, the plugin logs a warning and leaves the session untouched.

> **Do not stack tool masks blindly.** If another plugin also calls `tools.restrict()` for the same session, restrictions intersect. Disable one of them if tool visibility looks unexpected.

## Install

### DeepSeek Harness Desktop

1. Open **Settings → Plugins → Add plugin**.
2. Add this repository (or a local checkout folder, if your DSH version supports local sources).
3. Enable `dsh-tool-diet` if it is not enabled automatically.
4. Start or reload a session and run `/tool-diet-check`.

### DSH Web / CLI

Install into an existing profile using DSH's plugin command, for example from a published package or a Git source supported by your DSH version:

```sh
npx @deepseek-ai/dsh plugin --profile web add <package-or-git-source>
```

> Use the official Desktop Plugins page for the Desktop profile; the standalone CLI intentionally rejects `--profile desktop`.

After installation, restart or reload DSH so the bundle patch is discovered, then run `/tool-diet-check` in a session.

## Quick start

1. Run `/tool-diet-check` to see your current tool inventory. With no config file, everything is visible and auto-grouped MCP tools are listed under `mcp:<server>`.
2. Create `$DSH_HOME/dsh-tool-diet.json` (normally `~/.dsh/dsh-tool-diet.json`). Start from `config.example.json` in this repository.
3. Restart or reload DSH.
4. Switch modes and inspect again:

```text
/tool-diet-check
/tool-diet daily
/tool-diet-check
/tool-diet full
```

Example `/tool-diet-check` output:

```text
[Tool Diet] check
Mode: daily (Daily work) — hides: video, game | default: full
Tools: visible 6/11 (hidden 5) | tokens 560 / 2,060 | saved 1,500 (exact)
Groups (sorted by tokens):
  video (Video): 4 tools, visible 1, 870 tok
  game (Game): 2 tools, visible 0, 750 tok
  ungrouped: 4 tools, visible 4, 290 tok
  mcp:search: 1 tools, visible 1, 150 tok
Hidden groups: video, game
Top tools by tokens: mcp__game__shoot 400, mcp__game__preset 350, mcp__video__render 300, clip_trim 250, clip_add 200
Context estimate: system 1,000 + tools 560 + messages 500 = 2,060 tokens (window 128,000)
Without hiding, current session would be about 3,560 tokens.
```

## Commands

| Command | What it does |
| --- | --- |
| `/tool-diet` | Show the current mode, available modes, and usage. |
| `/tool-diet <mode>` | Switch this session to `<mode>`, persist the choice locally, and apply the mask immediately. Mode IDs are matched case-insensitively. |
| `/tool-diet-check` | Print the audit and token summary. Takes no arguments. Makes no model request. |

Commands are local UI commands. They do not consume a model turn.

## Configuration

Config file path, in order:

1. `$DSH_TOOL_DIET_CONFIG` if set.
2. Otherwise `$DSH_HOME/dsh-tool-diet.json`.
3. `$DSH_HOME` defaults to `~/.dsh`.

Plugin row config (the second argument to `apply(ctx, config)`) overrides the file at the top level: `defaultMode`, `groups`, `modes`.

```json
{
  "defaultMode": "full",
  "groups": [
    {
      "id": "video",
      "label": "Video tools",
      "match": ["mcp__video__*", "video_*", "clip_*"]
    },
    {
      "id": "game",
      "label": "Game tools",
      "match": ["mcp__game__*", "game_*"]
    }
  ],
  "modes": {
    "full": { "label": "Everything visible", "hide": [] },
    "daily": { "label": "Daily work", "hide": ["video", "game"] },
    "no-mcp": { "label": "Hide automatic MCP groups", "hide": ["mcp:*"] }
  }
}
```

### `defaultMode`

The mode used for sessions with no saved state. Defaults to `"full"`. If the named mode does not exist, the plugin logs a warning and falls back to `"full"`.

### `groups`

Each group has:

- `id` — non-empty string without whitespace. `ungrouped` and IDs starting with `mcp:` are reserved.
- `match` — non-empty array of case-sensitive glob patterns matched against the full tool name. Only `*` is a wildcard (`mcp__video__*` matches every video MCP tool).
- `label` — optional display name.

Resolution order:

1. Custom groups are tested in configuration order; the **first** match wins.
2. Otherwise, a tool matching `mcp__<server>__<name>` belongs to automatic group `mcp:<server>`.
3. Everything else is `ungrouped`.

> **Important:** custom groups win over automatic MCP grouping. If `mcp__video__render` matches a custom `video` group, it belongs to `video`, not `mcp:video`. Hiding `mcp:*` will not hide it; hide `video` instead. Tool names, group IDs, and patterns are case-sensitive.

### `modes`

Each key is a mode ID (no whitespace). Each value is:

- `label` — optional display name.
- `hide` — array of glob patterns matched against **group IDs**, not tool names. Examples:
  - `["video", "mcp:search"]` hides those two groups.
  - `["mcp:*"]` hides all automatic MCP namespace groups that were not claimed by a custom group.
  - `["*"]` hides every grouped tool (still never `ungrouped`, own tools, or `run_code`).
  - `[]` hides nothing.

`full` always exists; if your config does not define it, the plugin adds `full` with `hide: []`.

### Validation and reloading

- Invalid groups, modes, or fields are skipped with a warning; valid parts still load. A malformed JSON file falls back to defaults.
- Config is read when the plugin loads. Edit the file, then restart or reload DSH for changes to take effect.
- Run `/tool-diet` after reloading to confirm the mode list.

## How token numbers are produced

- **Exact tokens:** if DSH's `sessionProjections` exposes `contextHeaders` with per-tool token counts, those values are used and shown without `~`.
- **Estimated tokens:** otherwise the plugin estimates from each tool's schema JSON length (`ceil(length / 3.5)`). If only a name is available, it uses the average of exact values (minimum 400), or 400 when no exact values exist. Estimated totals are marked with `~` and `(estimated)`.
- No projection exists until at least one model request has populated session context data; `/tool-diet-check` will say so.
- Context estimate = `systemTokens + visible tool tokens + messageTokens`. "Without hiding" adds the tokens of all known tools instead of only visible ones.
- These numbers are for comparing groups and spotting bloat. They are not an invoice or a guarantee of provider-side caching behavior.

## State and privacy

- Session mode state is stored locally at `$DSH_HOME/storages/dsh-tool-diet/state.json` (at most 500 recent sessions, atomic write with a Windows fallback).
- No network requests, telemetry, API keys, local models, or external dependencies.
- The plugin does not read conversation text or modify messages/system prompt text. Its only effect on a request is restricting which inherited tools are visible and filtering those denied names from the final assembled tool list as a fallback.
- Removing the plugin or disposing an agent calls every restriction disposer it holds.

## How it works (for reviewers)

1. At plugin load it reads config once and compiles globs.
2. On session lifecycle events (`agent/created`, `agent/status` when running, `agent/pre-step`, a `systemPrompt` variable provider, and the `system-prompt/assemble` waterfall) it resolves the session mode and computes denied tool names from `tools.names(agent).restrictable`.
3. Only names that are both restrictable and in a hidden group are denied. It calls `agent.ctx.tools.restrict({ deny })` and stores the disposer. Unchanged signatures are skipped so repeated events do not re-restrict.
4. If the combined restriction throws, it retries one tool at a time and keeps successful restrictions. Failures are logged and surfaced as a note in the command reply.
5. `system-prompt/assemble` filters only names in the computed deny set as a second line of defense; it never filters own tools, ungrouped tools, or `run_code`.
6. On `agent/disposed` or plugin disposal, all held restrictions are released. Subagent sessions (origin `subagent` or `delegationDepth > 0`) are skipped entirely.

## Development

No dependencies to install:

```sh
npm test
npm run check
```

`npm test` runs Node's built-in test runner over pure rule tests and a mock DSH core covering: default no-op mode, grouped masking, own/ungrouped/`run_code` protection, exact and estimated token output, prompt-assembly fallback filtering, subagent skipping, invalid modes, restrict failure fallback, state persistence, disposal cleanup, and config validation. The plugin has also been exercised against real DSH 0.3.0-rc.2 (desktop core) and 0.3.0-rc.4 `ToolsService` + `SystemPrompt` compositions.

Repository layout:

```text
lib/config.js    config defaults, file loading, validation
lib/rules.js     globs, grouping, deny computation, token summaries
lib/store.js     local per-session state sidecar
lib/index.js     DSH plugin wiring, events, commands
test/            node:test suites
```

## License

MIT — see [LICENSE](LICENSE).