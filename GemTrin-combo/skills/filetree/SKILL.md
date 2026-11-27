---
name: filetree
description: "Show the file tree with git status and what the agent read, wrote or committed; args [path] (no path = cwd), or open/edit/copy/select a file. Use only when the user runs /filetree."
---

# /filetree

Run this command from the workspace, passing the user's arguments after `filetree` exactly as typed:

```
node "<this skill's folder>/../../scripts/command.mjs" filetree <arguments>
```

`<this skill's folder>` is the directory holding this SKILL.md; use its absolute path. Arguments:

- nothing: the tree of the current folder (it then follows the cwd); a path: the tree of that folder
- `open <file>`: open the file as the `open` option says (default app, `editor`, `preview` or a command)
- `edit <file> [line]`: open it with the `edit` option, else `$VISUAL`/`$EDITOR`
- `copy <file> [abs]`: copy its path relative to the tree's root, or absolute
- `select [file]`: mark the file the user means by "this" (no file clears it)
- `hidden`, `size`: toggle hidden files, toggle the size column

Show the command's output to the user verbatim, in a code block, and do nothing else.
