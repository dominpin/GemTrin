// The one hooks module, as hooks/register.tsx was: every lifecycle event of agy
// comes here and runs through the parts in the original order (savvy-progress,
// cache-tax, filetree). Blast Radius has its own script on run_command, so it
// answers before any of these see the command.
//
//   node ./scripts/hook.mjs <SessionStart|PreInvocation|PostInvocation|Stop|PreToolUse|PostToolUse>
//
// A conversation is a worker (subagent) when agy's hook environment names a
// different parent conversation, or when the main session has just delegated
// and this conversation is new. Workers only feed the Agents panel.

import { pathToFileURL } from 'node:url'
import { config, mainConversation, out, readConv, readGlobal, readStdin, updateConv, updateGlobal, userNote } from './common.mjs'
import * as savvy from './savvy.mjs'
import * as cache from './cachetax.mjs'
import * as tree from './filetree.mjs'

const RECENT_DELEGATION_MS = 10 * 60 * 1000

/** The parent conversation of a worker, or '' for a top-level session. */
export function parentOf(conversationId, event) {
  if (!conversationId) return ''
  const known = readConv(conversationId)
  if (known.parent) return known.parent
  const env = process.env.ANTIGRAVITY_CONVERSATION_ID
  let parent = env && env !== conversationId ? env : ''
  if (!parent) {
    const main = mainConversation()
    if (main && main !== conversationId && !(event === 'SessionStart' && readGlobal().statusConv !== main)) {
      const m = readConv(main).savvy
      const recent = (m?.pending ?? []).some(p => Date.now() - p.at < RECENT_DELEGATION_MS)
      if (recent) parent = main
    }
  }
  if (parent) updateConv(conversationId, s => { s.parent = parent })
  return parent
}

const ours = args => {
  const server = String(args?.ServerName ?? '')
  return server === savvy.SERVER || server.endsWith('_savvy') && server.startsWith('gemtrin-combo')
}

export async function handle(event, p) {
  const id = String(p.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '')
  const parent = parentOf(id, event)

  if (event === 'SessionStart') {
    if (parent) {
      savvy.workerEvent(parent, id, event, p)
      return {}
    }
    updateGlobal(g => { g.lastSession = id })
    const notes = cache.sessionStart(id, p)
    // filetree `start: on`: the tree, shown to the user once, never to the model.
    if (config().start !== 'off') {
      const root = tree.setRoot(id, '', p.cwd || '')
      notes.push('```\n' + tree.render(id, { cwd: root, color: false }).join('\n') + '\n```')
    }
    return notes.length ? { injectSteps: notes.map(userNote) } : {}
  }

  if (event === 'PreInvocation') {
    if (parent) {
      savvy.workerEvent(parent, id, event, p)
      return {}
    }
    // cache-tax's guard first: a send it stops never reaches the file tree.
    const { inject, terminate } = cache.preInvocation(id, p)
    const queued = popNotes(id)
    const steps = [...queued.map(userNote), ...inject]
    if (terminate) return { injectSteps: steps, terminationBehavior: 'terminate' }
    if (Number(p.invocationNum ?? 0) === 0) {
      for (const text of tree.promptContext(id, p)) steps.push({ systemMessage: { systemMessage: text } })
    }
    return steps.length ? { injectSteps: steps } : {}
  }

  if (event === 'PostInvocation') {
    if (parent) savvy.workerEvent(parent, id, event, p)
    else cache.postInvocation(id, p)
    return {}
  }

  if (event === 'Stop') {
    if (parent) savvy.workerEvent(parent, id, event, p)
    else pushNotes(id, cache.turnComplete(id, p))
    return {}
  }

  if (event === 'PreToolUse') {
    const name = String(p.toolCall?.name ?? '')
    const args = p.toolCall?.args ?? {}
    if (name === 'call_mcp_tool' && ours(args)) {
      const tool = String(args.ToolName ?? '')
      const input = args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {}
      const result = tool === savvy.PROGRESS_TOOL ? savvy.progressCall(id, input, Boolean(parent))
        : tool === savvy.STEP_TOOL ? savvy.stepCall(id, input, parent)
        : 'ok'
      // The MCP server answers the call with what the hook decided.
      updateGlobal(g => { g.toolResults = { ...(g.toolResults ?? {}), [tool]: { result, at: Date.now() } } })
      // The tools only draw: they run without a prompt, as they did in Claude Code.
      return { decision: 'allow' }
    }
    if (name === 'invoke_subagent') {
      if (parent) savvy.workerEvent(parent, id, event, p)
      const overwrite = savvy.subagentPre(id, args)
      return overwrite ? { decision: 'ask', overwrite } : { decision: 'ask' }
    }
    if (parent) savvy.workerEvent(parent, id, event, p)
    return { decision: 'ask' }
  }

  if (event === 'PostToolUse') {
    const name = String(p.toolCall?.name ?? '')
    if (parent) savvy.workerEvent(parent, id, event, p)
    if (name === 'invoke_subagent') savvy.subagentPost(id, p.toolCall?.args ?? {})
    tree.toolDone(parent || id, p)
    return {}
  }
  return {}
}

// Messages cache-tax wrote with $.ui.log; agy shows them at the next model call.
function pushNotes(id, notes) {
  if (notes.length) updateConv(id, s => { s.notes = [...(s.notes ?? []), ...notes].slice(-10) })
}
function popNotes(id) {
  const s = readConv(id)
  if (!s.notes?.length) return []
  updateConv(id, st => { st.notes = [] })
  return s.notes
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const event = process.argv[2] ?? ''
  const payload = await readStdin()
  let result = {}
  try {
    result = await handle(event, payload)
  } catch (err) {
    // A broken part never blocks the agent; PreToolUse hands back to agy's own check.
    process.stderr.write(`gemtrin-combo ${event}: ${err?.stack ?? err}\n`)
    result = event === 'PreToolUse' ? { decision: 'ask' } : {}
  }
  out(result)
}
