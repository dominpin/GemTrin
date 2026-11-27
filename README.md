# GemTrin: GroundTron for Antigravity (`agy`)

The **gemtrin-combo** Claude Code mod from `GroundTron-main`, ported to the Antigravity CLI (`agy`, tested with 1.5.18 on Windows 10) and Gemini models. Its four parts still work together and use the same palette:

| Part | What it does in agy | Commands |
| --- | --- | --- |
| savvy-progress | Progress bar in the status line from the `progress` tool, workers report with `step`, Agents panel | `/agents-info`, skill `task-progress` |
| filetree | File tree with git status, diff counts and what the agent read (purple), wrote (orange) or committed (green) | `/filetree [path]` |
| cache-tax | Status line row for the prompt cache, refuses a cold send once, keepwarm pings | `/keepwarm`, `/cache-tax` |
| blast-radius | Holds risky shell commands (`rm -rf`, `git reset --hard`, force push, `find -delete`, migrations, ...) and shows what they would destroy before you choose Proceed or Cancel | — |

```
GemTrin/
├── GemTrin-combo/            agy plugin
│   ├── plugin.json  hooks.json  mcp_config.json
│   ├── skills/                  task-progress, keepwarm, cache-tax, agents-info, filetree
│   ├── scripts/                 hook.mjs, blast-radius.mjs, mcp-server.mjs, statusline.mjs, command.mjs, parts
│   ├── tests/combo.test.mjs
│   └── licenses/
└── tools/blast-classify-check.mjs
```

## Install (Windows)

You need Node.js 18 or newer and Git for Windows on `PATH`. Blast Radius measures with Git Bash, as the original did, and never with WSL's `bash.exe`.

1. Install the plugin:
   ```powershell
   agy plugin install "$env:USERPROFILE\Downloads\GemTrin\gemtrin-combo"
   agy plugin list
   ```
2. Turn on the band rows (the progress bar, the Agents panel and cache-tax). Add this to `%USERPROFILE%\.gemini\antigravity-cli\settings.json`. Use the plugin path that `agy plugin list --json` prints if yours differs:
   ```json
   "statusLine": {
     "command": "node \"%USERPROFILE%\\.gemini\\config\\plugins\\gemtrin-combo\\scripts\\statusline.mjs\"",
     "stack_with_default": true
   }
   ```
3. Optional: let the progress tools run without a prompt in headless `-p` mode. Add `"mcp(gemtrin-combo_savvy/progress)"` and `"mcp(gemtrin-combo_savvy/step)"` to `permissions.allow` in the same file.
4. Restart `agy`. `/hooks`, `/skills` and `/mcp` should list the plugin's parts.

Check the install: `node --test gemtrin-combo\tests\combo.test.mjs` and `node tools\blast-classify-check.mjs`.

## Options

Claude Code's `userConfig` form has no agy equivalent. Put the options in `%USERPROFILE%\.gemini\gemtrin-combo\config.json`, which is also where the shared state lives. Each option keeps its original name and default: `language` (auto|en|ru|he), `autoOpen` (savvy|any), `activity`, `glyphs`, `follow`, `start`, `column`, `hints`, `open`, `edit`. Three options are new because Gemini publishes neither of these values per model:

```json
{ "cacheTtlMinutes": 60, "pingAfterMinutes": 50,
  "prices": { "gemini-4-hydrogen": [1.25, 10, 0.125] } }
```

`prices` maps a model id substring to `[input, output, cache read]` in USD per million tokens. The example numbers are placeholders; enter real prices for your model. Without a matching row, costs show `n/a`.

## Claude-specific mechanisms and their agy workarounds

| Claude Code | agy |
| --- | --- |
| One TSX hooks module (`register.tsx`) chained with `link` | `hooks.json` → `scripts/hook.mjs`, which runs the parts in the same order. State lives in JSON files instead of `$.state`/`$.store`. |
| Blast Radius pane with Proceed/Cancel; the hook held the call | A `PreToolUse` hook on `run_command` answers `force_ask` with the report. agy's own approval prompt shows it (Approve = Proceed, Deny = Cancel), even when the command is on an allow list. Safe commands get `ask`, which hands them back to agy's normal permission check. |
| `$.tool.register` progress/step | An MCP server (`mcp-server.mjs`). The `PreToolUse` hook on `call_mcp_tool` applies the call, because only the hook knows whether the main session or a worker is calling. |
| `agent.spawn` brief injection, `turn.step` usage per subagent | `PreToolUse` on `invoke_subagent` appends the step brief through `overwrite`. Worker tokens and context come from each worker's `transcript_full.jsonl`. |
| AbovePrompt band, Agents pane, filetree pane | agy has no panes. The band rows go in the status line, and the Agents panel shows there while it is open. `/filetree` prints the tree. With `start: on`, the tree is shown once at session start (to you only). Keyboard navigation, mouse, hover and the live shimmer have no equivalent. Enter, `e`, `y` and the header toggles became `/filetree open, edit, copy, hidden, size`. The tree selection became `/filetree select`. |
| `prompt.submit` drop (cold guard), `$.ui.log` | `PreInvocation` injects an `errorMessage` with `terminationBehavior: terminate`. Log lines show as user-only system messages at the next model call. |
| `$.model.fork` keepwarm ping, `$.clock` timers | agy has no fork. The MCP server, which lives as long as the session, runs the timer and pings with `agy --conversation <id> -p "Reply with the single word: warm"`. **That ping and its reply are added to the conversation.** It also runs automatically for 3h after a paid cold send, as in the original. `/keepwarm off` stops it. |
| Anthropic 1h cache write price | Gemini bills no cache write. A cold send pays the context at the plain input rate instead of the cache-read rate, measured from `cache_read_tokens`. The TTL and prices are options (see above). |
| Theme setting, NO_COLOR | agy's `colorScheme`: any scheme with "light" in its name gets the light palette. `NO_COLOR` is honoured. |

These original behaviours have no agy hook and are not ported: the per-prompt origin check (prompts sent by schedules or peers), the warning about a duplicate cache-tax hook plugin, the omarchy theme file (Linux only), and Grep/Glob result reveal (`PostToolUse` doesn't carry tool output). The browser extension **groundtron-side-tree** (and its zip builder) runs on the claude.ai web page, not in Claude Code, and has no Antigravity counterpart. It is not part of this port.

Licenses: savvy-progress, filetree, cache-tax MIT; blast-radius Apache-2.0 (`gemtrin-combo/licenses/`).
