---
name: keepwarm
description: "Keep the prompt cache warm (cache-tax): bare for 6h, a window such as 90m, always, off, or status. Use only when the user runs /keepwarm."
---

# /keepwarm

Run this command from the workspace, passing the user's arguments after `keepwarm` exactly as typed (none for a bare `/keepwarm`):

```
node "<this skill's folder>/../../scripts/command.mjs" keepwarm <arguments>
```

`<this skill's folder>` is the directory holding this SKILL.md; use its absolute path. Arguments: nothing (6h window), a window such as `90m` or `2h` (optionally `every 5m`), `always`, `off`, `status`.

Show the command's output to the user verbatim and do nothing else.
