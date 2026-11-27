// The plugin's MCP server (stdio, JSON-RPC, no dependencies).
//
// It stands in for two things the Claude Code engine gave the mod:
//   $.tool.register progress / step -> the `progress` and `step` tools here. The
//     PreToolUse hook on call_mcp_tool has already applied the call (only it
//     knows the calling conversation) and left the answer in global.json.
//   $.clock.after / every            -> this process lives as long as the agy
//     session, so cache-tax's keepwarm timer runs here (cachetax.tick).

import readline from 'node:readline'
import { pathToFileURL } from 'node:url'
import { readGlobal } from './common.mjs'
import { PHASES, TIERS } from './savvy.mjs'
import { tick } from './cachetax.mjs'

const TOOLS = [
  {
    name: 'progress',
    description:
      'Report multi-step task progress to the progress bar in the status line and the agents panel. ' +
      'Call it after presenting the plan (title, total, tasks, phase "delegate"), each time a task is accepted (done), ' +
      'when switching phase or re-planning (tasks), and once at the end with finished: true. Fields left out keep their previous value. ' +
      'For the main session only: a call from a subagent is ignored (workers report with `step`).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the overall task, a few words.' },
        total: { type: 'integer', minimum: 0, description: 'Number of planned worker tasks.' },
        done: { type: 'integer', minimum: 0, description: 'Number of tasks accepted after review.' },
        phase: { type: 'string', enum: PHASES },
        finished: { type: 'boolean', description: 'True once the flow is closed.' },
        tasks: {
          type: 'array',
          description: 'The planned worker tasks in order, numbered from 1. Each title must equal the description the task will be delegated with, so the panel can match runs to tasks.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'A few words; reused verbatim as the subagent description.' },
              tier: { type: 'string', enum: TIERS },
              after: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the tasks this one waits for.' },
            },
            required: ['title', 'tier'],
          },
        },
      },
    },
  },
  {
    name: 'step',
    description:
      'For savvy-flow workers: report progress on your own task to the agents panel. ' +
      'Right after reading the brief, call it with `total` (your plan in 3-8 steps) and `done: 0`; ' +
      'call it again as each step finishes. Cheap and silent: it only draws a bar.',
    inputSchema: {
      type: 'object',
      properties: {
        done: { type: 'integer', minimum: 0, description: 'Steps finished so far.' },
        total: { type: 'integer', minimum: 1, description: 'Steps planned; may change if the plan changes.' },
        note: { type: 'string', description: 'The step in progress, a few words.' },
      },
      required: ['done'],
    },
  },
]

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')

export function answer(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'gemtrin-combo', version: '0.1.0' } } }
  }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'tools/call') {
    const name = params?.name
    if (!TOOLS.some(t => t.name === name)) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } }
    const left = readGlobal().toolResults?.[name]
    const text = left && Date.now() - left.at < 30_000 ? left.result : 'ok'
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (id !== undefined && id !== null) {
    // Anything else (agy opens with server/discover) gets an empty result, which agy accepts.
    return { jsonrpc: '2.0', id, result: {} }
  }
  return null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const reply = answer(msg)
    if (reply) send(reply)
  })
  process.stdin.on('end', () => process.exit(0))
  const timer = setInterval(() => {
    try {
      tick()
    } catch (err) {
      process.stderr.write(`keepwarm: ${err?.message ?? err}\n`)
    }
  }, 15_000)
  timer.unref?.()
  // stdin keeps the process alive; the timer must not on its own.
}
