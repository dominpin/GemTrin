---
name: agents-info
description: "Show or hide the panel of subagents (running, finished and planned, with model, context, cost and time) in the status line. Use only when the user runs /agents-info."
---

# /agents-info

Run this command from the workspace, passing the user's arguments after `agents-info` exactly as typed:

```
node "<this skill's folder>/../../scripts/command.mjs" agents-info <arguments>
```

`<this skill's folder>` is the directory holding this SKILL.md; use its absolute path. Arguments: nothing (toggle the panel in the status line), `open` (open it without toggling), `compact` (collapse/expand rows), `done` (collapse/expand finished agents), `dismiss` (hide the progress bar).

Show the command's output to the user verbatim, in a code block, and do nothing else.
