// The original tests/combo.test.ts, on node:test against the agy port.
//   node --test gemtrin-combo/tests/
// State and agy settings go to a temporary folder, never to ~/.gemini.

import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-combo-'))
process.env.GEMTRIN_HOME = path.join(tmp, 'state')
process.env.GEMTRIN_AGY_DIR = path.join(tmp, 'agy')
delete process.env.NO_COLOR
delete process.env.ANTIGRAVITY_CONVERSATION_ID
fs.mkdirSync(process.env.GEMTRIN_AGY_DIR, { recursive: true })
const work = fs.mkdtempSync(path.join(tmp, 'work-'))
fs.writeFileSync(path.join(work, 'a.txt'), 'x')

const { handle } = await import('../scripts/hook.mjs')
const { draw } = await import('../scripts/statusline.mjs')
const { run } = await import('../scripts/command.mjs')
const common = await import('../scripts/common.mjs')
const cache = await import('../scripts/cachetax.mjs')
const { answer } = await import('../scripts/mcp-server.mjs')

const setScheme = scheme => fs.writeFileSync(path.join(process.env.GEMTRIN_AGY_DIR, 'settings.json'), JSON.stringify({ colorScheme: scheme }))
const ansi = hex => `38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}m`
const base = id => ({ conversationId: id, cwd: work, workspacePaths: [work], modelName: 'gemini-test', transcriptPath: path.join(tmp, 'none.jsonl') })
const mcpCall = (id, tool, args) => handle('PreToolUse', { ...base(id), toolCall: { name: 'call_mcp_tool', id: 't', args: { ServerName: 'gemtrin-combo_savvy', ToolName: tool, Arguments: args } } })

describe('gemtrin-combo', () => {
  before(() => setScheme('terminal'))

  test('one SessionStart reaches all three parts that hook it', async () => {
    const r = await handle('SessionStart', base('S1'))
    assert.ok(Array.isArray(r.injectSteps), 'filetree start: the tree is shown')
    assert.match(r.injectSteps[0].systemMessage.metadata.user_markdown, /Files: /)
    assert.equal(r.injectSteps[0].systemMessage.systemMessage, '', 'the model never reads it')
    assert.equal(common.readGlobal().lastSession, 'S1')
    assert.ok(common.readConv('S1').cache, 'cache-tax seeded the session')
    const tools = answer({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools.map(t => t.name)
    assert.deepEqual(tools, ['progress', 'step'])
    for (const name of ['task-progress', 'keepwarm', 'cache-tax', 'agents-info', 'filetree']) {
      assert.ok(fs.existsSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url)), `skill ${name}`)
    }
  })

  test('a prompt passes through cache-tax and the file tree to the model', async () => {
    const r = await handle('PreInvocation', { ...base('S1'), invocationNum: 0, lastUserInput: 'hello' })
    assert.notEqual(r.terminationBehavior, 'terminate')
  })

  test('a turn completes through savvy-progress and cache-tax', async () => {
    await handle('PostInvocation', { ...base('S1'), invocationNum: 0 })
    assert.deepEqual(await handle('Stop', { ...base('S1'), terminationReason: 'NO_TOOL_CALL' }), {})
    assert.ok(common.readConv('S1').cache.lastRequestAt > 0)
  })

  for (const [scheme, accent, success] of [['dark', '#D97757', '#5FBF8F'], ['light', '#B8532F', '#1E7B4F']]) {
    test(`${scheme}: the progress row and the cache row are drawn alike`, async () => {
      setScheme(scheme)
      const id = `band-${scheme}`
      await handle('SessionStart', base(id))
      run(['keepwarm', '90m'], { conversationId: id })
      await mcpCall(id, 'progress', { title: 'Demo', total: 4, done: 1, phase: 'delegate' })
      await handle('PostInvocation', { ...base(id), invocationNum: 0 }) // a request just now: warm
      const rows = draw({ conversation_id: id, terminal_width: 100 }).split('\n')
      assert.equal(rows.length, 2)
      assert.ok(rows[0].includes(ansi(accent)) && rows[0].includes('Demo'))
      assert.ok(rows[1].includes(ansi(success)) && rows[1].includes('cache-tax') && rows[1].includes('warm'))
      setScheme('terminal')
    })
  }
})

// The bar moves with the workers, not only when the orchestrator reports.
describe('progress bar', () => {
  test('grows task by task from what the agents do', async () => {
    const id = 'MAIN'
    await handle('SessionStart', base(id))
    common.updateGlobal(g => { g.statusConv = id; g.statusAt = Date.now() })
    await mcpCall(id, 'progress', { title: 'Demo', phase: 'delegate', tasks: [{ title: 'one', tier: 'light' }, { title: 'two', tier: 'light' }, { title: 'three', tier: 'light' }] })
    assert.equal(common.readGlobal().toolResults.progress.result, 'ok: Tasks 0/3')
    const spawn = async description => {
      const r = await handle('PreToolUse', { ...base(id), toolCall: { name: 'invoke_subagent', id: description, args: { Subagents: [{ SubagentType: 'savvy-light', Description: description, Prompt: 'do it' }] } } })
      assert.equal(r.decision, 'ask')
      assert.ok(r.overwrite.Subagents[0].Prompt.includes('Progress reporting'), 'the savvy worker is briefed')
    }
    const bar = () => draw({ conversation_id: id, terminal_width: 100 }).split('\n')[0].replace(/\x1b\[[0-9;]*m/g, '')
    await spawn('one')
    await spawn('two')
    await handle('PreInvocation', { ...base('A1'), invocationNum: 0 })
    await handle('PreInvocation', { ...base('A2'), invocationNum: 0 })
    let shown = bar()
    assert.ok(shown.includes('▒'), 'two workers running: the lighter layer')
    assert.ok(!shown.includes('█'), 'nothing finished yet')

    // The first worker finishes. The orchestrator has reported nothing.
    await handle('Stop', { ...base('A1'), terminationReason: 'NO_TOOL_CALL' })
    assert.ok(bar().includes('1/3'))

    // The second worker reports it is halfway: the bar sits between 1 and 2 of 3.
    await mcpCall('A2', 'step', { done: 1, total: 2 })
    assert.equal(common.readGlobal().toolResults.step.result, 'ok')
    shown = bar()
    const cells = shown.match(/[█▒░]+/)[0]
    const filled = (cells.match(/█/g) ?? []).length
    assert.ok(filled / cells.length > 1 / 3 && filled / cells.length < 2 / 3)

    // A worker cannot rename or finish the flow.
    await mcpCall('A2', 'progress', { title: 'Hijack' })
    assert.match(common.readGlobal().toolResults.progress.result, /^ignored/)
    assert.ok(run(['agents-info', 'open'], { conversationId: id }).includes('one'))
  })
})

describe('cache-tax', () => {
  test('a cold send is refused once, then goes through', async () => {
    const id = 'COLD'
    await handle('SessionStart', base(id))
    common.updateConv(id, s => { s.cache.lastRequestAt = Date.now() - 2 * 60 * 60 * 1000; s.cache.ctx = 120000 })
    const first = await handle('PreInvocation', { ...base(id), invocationNum: 0, lastUserInput: 'back again' })
    assert.equal(first.terminationBehavior, 'terminate')
    assert.match(first.injectSteps.at(-1).errorMessage.userMessage, /went cold/)
    const second = await handle('PreInvocation', { ...base(id), invocationNum: 0, lastUserInput: 'back again' })
    assert.notEqual(second.terminationBehavior, 'terminate')
    run(['cache-tax', 'guard', 'warn'], { conversationId: id })
    assert.match(run(['cache-tax'], { conversationId: id }), /guard {7}warn only/)
  })

  test('durations parse and print as before', () => {
    assert.equal(cache.parseDuration('90m'), 90 * 60000)
    assert.equal(cache.parseDuration('1h30m'), 90 * 60000)
    assert.equal(cache.parseDuration('x'), null)
    assert.equal(cache.fmtDuration(90 * 60000), '1h30m')
    assert.equal(cache.fmtDuration(50 * 3600000), '2d 2h')
  })
})

describe('cache-tax model switch note', () => {
  const b = { from_model: 'gemini-a', to_model: 'gemini-b', source: 'command', context_tokens: 120_000, prompt_cache_warm: true, ttl: '1h00m', usd: 0.48 }
  test('says what a switch costs while the cache is warm', () => {
    const text = cache.modelSwitchText(b)
    assert.ok(text.includes('gemini-a → gemini-b'))
    assert.ok(text.includes('120k tokens'))
    assert.ok(text.includes('$0.48'))
  })
  test('says nothing when nothing is lost', () => {
    assert.equal(cache.modelSwitchText({ ...b, prompt_cache_warm: false }), null)
    assert.equal(cache.modelSwitchText({ ...b, context_tokens: 0 }), null)
    assert.equal(cache.modelSwitchText({ ...b, source: 'resume' }), null)
    assert.equal(cache.modelSwitchText({ ...b, to_model: b.from_model }), null)
  })
})

describe('filetree', () => {
  test('reads and writes show in the tree; selection becomes context', async () => {
    const id = 'TREE'
    await handle('SessionStart', base(id))
    await handle('PostToolUse', { ...base(id), toolCall: { name: 'read_file', args: { Path: path.join(work, 'a.txt') } }, error: '' })
    const lines = run(['filetree'], { conversationId: id, cwd: work })
    assert.match(lines, /a\.txt.*●/)
    assert.match(run(['filetree', 'select', 'a.txt'], { conversationId: id, cwd: work }), /selected/)
    const r = await handle('PreInvocation', { ...base(id), invocationNum: 0, lastUserInput: 'what is in this?' })
    assert.ok(r.injectSteps.some(st => /selected in the file tree/.test(st.systemMessage?.systemMessage ?? '')))
  })
})

describe('keepwarm timer', () => {
  test('pings when the idle stretch is over, and only then', async () => {
    const id = 'PING'
    await handle('SessionStart', base(id))
    run(['keepwarm', '2h'], { conversationId: id })
    const sent = []
    common.updateConv(id, s => { s.cache.lastRequestAt = Date.now() - 10 * 60000 })
    cache.tick(Date.now(), conv => sent.push(conv))
    assert.deepEqual(sent, [], 'not due yet')
    common.updateConv(id, s => { s.cache.lastRequestAt = Date.now() - 51 * 60000 })
    cache.tick(Date.now(), (conv, cwd, done) => { sent.push(conv); done(false, 'the API call failed') })
    assert.deepEqual(sent, [id])
    assert.equal(common.readConv(id).cache.retries, 1, 'a failed ping is retried')
    common.updateConv(id, s => { s.cache.lastRequestAt = Date.now() - 2 * 60 * 60000 })
    sent.length = 0
    cache.tick(Date.now(), conv => sent.push(conv))
    assert.deepEqual(sent, [], 'a cold cache is never pinged')
  })
})
