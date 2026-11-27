# GemTrin: a plugin for Antigravity (`agy`)

**gemtrin-combo** is a plugin for the Antigravity CLI (`agy`, tested with 1.5.18 on Windows 10) and Gemini models. Only the parts that work well inside agy are kept. agy has no panes and no fork, so the file tree, the Agents panel and keepwarm were dropped.

| Part | What it does in agy | Needs typing? |
| --- | --- | --- |
| savvy-progress | Progress bar in the status line from the `progress` tool (skill `task-progress`) | no |
| cache-tax | Status line row for the prompt cache; prices a cold send and refuses it once | `/cache-tax` is optional (card, `guard warn\|refuse`) |
| blast-radius | Holds risky shell commands (`rm -rf`, `git reset --hard`, force push, `find -delete`, migrations, ...) and shows what they would destroy before you choose Proceed or Cancel | no |

```
GemTrin/
├── GemTrin-combo/            agy plugin
│   ├── plugin.json  hooks.json  mcp_config.json
│   ├── skills/                  task-progress, cache-tax
│   ├── scripts/                 hook.mjs, blast-radius.mjs, mcp-server.mjs, statusline.mjs, command.mjs, parts
│   ├── tests/combo.test.mjs
│   └── licenses/
├── GemTrin-side-tree/        browser extension for gemini.google.com (separate from the plugin)
└── tools/blast-classify-check.mjs
```

## Install (Windows)

You need Node.js 18 or newer and Git for Windows. Blast Radius measures with Git Bash, as the original did, and never with WSL's `bash.exe`.

1. Install the plugin from the folder where it lives:
   ```powershell
   agy plugin install .\GemTrin-combo
   agy plugin list
   ```
2. Turn on the status line rows (progress bar and cache-tax). Add this to `%USERPROFILE%\.gemini\antigravity-cli\settings.json`. Use the plugin path that `agy plugin list --json` prints if yours differs, with forward slashes and no quotes (agy passes quotes to `node` literally):
   ```json
   "statusLine": {
     "command": "node C:/Users/<you>/.gemini/config/plugins/gemtrin-combo/scripts/statusline.mjs",
     "stack_with_default": true
   }
   ```
3. Optional: let the progress tools run without a prompt in headless `-p` mode. Add `"mcp(gemtrin-combo_savvy/progress)"` and `"mcp(gemtrin-combo_savvy/step)"` to `permissions.allow` in the same file.
4. Restart `agy`. `/hooks`, `/skills` and `/mcp` should list the plugin's parts.

Check the install: `node --test GemTrin-combo\tests\combo.test.mjs` and `node tools\blast-classify-check.mjs`.

## Options

Put the options in `%USERPROFILE%\.gemini\gemtrin-combo\config.json`, which is also where the shared state lives: `language` (auto|en|ru|he), `autoOpen` (savvy|any). cache-tax has two more, because Gemini publishes neither value per model:

```json
{ "cacheTtlMinutes": 60,
  "prices": { "gemini-4-hydrogen": [1.25, 10, 0.125] } }
```

`prices` maps a model id substring to `[input, output, cache read]` in USD per million tokens. The example numbers are placeholders; enter real prices for your model. Without a matching row, costs show `n/a`.

## How Claude Code mechanisms map to agy

| Claude Code | agy |
| --- | --- |
| One TSX hooks module (`register.tsx`) chained with `link` | `hooks.json` → `scripts/hook.mjs`, which runs the parts in the same order. State lives in JSON files instead of `$.state`/`$.store`. |
| Blast Radius pane with Proceed/Cancel | A `PreToolUse` hook on `run_command` answers `force_ask` with the report. agy's own approval prompt shows it (Approve = Proceed, Deny = Cancel), even when the command is on an allow list. Safe commands get `ask`, which hands them back to agy's normal permission check. |
| `$.tool.register` progress/step | An MCP server (`mcp-server.mjs`). The `PreToolUse` hook on `call_mcp_tool` applies the call, because only the hook knows whether the main session or a worker is calling. |
| `agent.spawn` brief injection | `PreToolUse` on `invoke_subagent` appends the step brief through `overwrite`. |
| AbovePrompt band | Status line rows. |
| `prompt.submit` drop (cold guard), `$.ui.log` | `PreInvocation` injects an `errorMessage` with `terminationBehavior: terminate`. Log lines show as user-only system messages at the next model call. |
| Anthropic 1h cache write price | Gemini bills no cache write. A cold send pays the context at the plain input rate instead of the cache-read rate, measured from `cache_read_tokens`. The TTL and prices are options. |
| Theme setting, NO_COLOR | agy's `colorScheme`: any scheme with "light" in its name gets the light palette. `NO_COLOR` is honoured. |

## Not ported

- **filetree** (`/filetree`): agy has no panes, so the tree could only be printed on request.
- **Agents panel** (`/agents-info`): the status line is too small for it. The progress bar still follows the workers.
- **keepwarm** (`/keepwarm`, the automatic 3h window): agy has no fork, so every ping would be added to your conversation and cost tokens. cache-tax still warns and refuses a cold send once.
- The per-prompt origin check, the duplicate cache-tax hook warning, the omarchy theme file (Linux only), and Grep/Glob result reveal (`PostToolUse` doesn't carry tool output).

The browser extension in `GemTrin-side-tree/` runs on `gemini.google.com`, not in agy. Load it unpacked from `chrome://extensions`; it is not part of the plugin.

Licenses: savvy-progress and cache-tax MIT; blast-radius Apache-2.0 (`GemTrin-combo/licenses/`).
