---
name: cache-tax
description: "Prompt cache state, cold price and this session's cold sends; guard warn|refuse (cache-tax). Use only when the user runs /cache-tax."
---

# /cache-tax

Run this command from the workspace, passing the user's arguments after `cache-tax` exactly as typed (none for a bare `/cache-tax`):

```
node "<this skill's folder>/../../scripts/command.mjs" cache-tax <arguments>
```

`<this skill's folder>` is the directory holding this SKILL.md; use its absolute path. Arguments: nothing or `status` (the card), `guard warn`, `guard refuse`.

Show the command's output to the user verbatim, in a code block, and do nothing else.
