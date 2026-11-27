// The band above Claude Code's prompt, drawn in agy's status line instead.
//
// agy runs this on every state change with the session state as JSON on stdin
// (settings.json "statusLine": {"command": "node .../statusline.mjs",
// "stack_with_default": true}). It prints, in this order, the rows the original
// drew in the AbovePrompt band: savvy-progress's bar, the Agents panel while it
// is open (the pane had no other place to go), and cache-tax's keepwarm row.
//
// It also tells the other scripts which conversation is the main one and what
// the CLI estimates subagents have cost so far.

import { pathToFileURL } from 'node:url'
import { readConv, readGlobal, readStdin, updateGlobal } from './common.mjs'
import * as savvy from './savvy.mjs'
import * as cache from './cachetax.mjs'

const PANEL_MAX_ROWS = 12

export function draw(input, now = Date.now()) {
  const id = String(input.conversation_id ?? '')
  const cols = Number(input.terminal_width) || 100
  const g = readGlobal()
  const window = Number(input.context_window?.context_window_size) || 0
  const subagentUsd = typeof input.cost?.subagent_usd === 'number' ? input.cost.subagent_usd : undefined
  if (id && (g.statusConv !== id || now - (g.statusAt ?? 0) > 60_000 || (window && g.contextWindow !== window) || g.subagentUsd !== subagentUsd)) {
    updateGlobal(gl => {
      gl.statusConv = id
      gl.statusAt = now
      if (window) gl.contextWindow = window
      gl.subagentUsd = subagentUsd
    })
  }
  if (!id) return ''
  const s = readConv(id)
  const rows = []
  const band = savvy.bandRow(s, cols)
  if (band) rows.push(band)
  if (s.savvy?.panel?.isOpen) {
    const lines = savvy.panelLines(s, { cols })
    rows.push(...lines.slice(0, PANEL_MAX_ROWS))
    if (lines.length > PANEL_MAX_ROWS) rows.push(`  … /agents-info for all ${lines.length - PANEL_MAX_ROWS} more rows`)
  }
  const warm = cache.bandRow(s, now)
  if (warm) rows.push(warm)
  return rows.join('\n')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.stdout.write(draw(await readStdin()))
  } catch (err) {
    process.stderr.write(String(err?.message ?? err))
  }
}
