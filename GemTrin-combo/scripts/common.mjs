// Shared plumbing for the four parts: where state lives, how it is read and
// written, the user's options, and the transcript that stands in for the
// engine's usage events.
//
// Claude Code gave each part `$.state`, `$.store` and a live engine. agy runs
// hooks, the MCP server and the status line as separate short processes, so the
// state they share is kept as JSON files under ~/.gemini/gemtrin-combo/.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const HOME = os.homedir()
export const ROOT = process.env.GEMTRIN_HOME || path.join(HOME, '.gemini', 'gemtrin-combo')
export const AGY_DIR = process.env.GEMTRIN_AGY_DIR || path.join(HOME, '.gemini', 'antigravity-cli')
const CONV_DIR = path.join(ROOT, 'conversations')
const GLOBAL = path.join(ROOT, 'global.json')
const CONFIG = path.join(ROOT, 'config.json')

// The userConfig options of the Claude Code manifest, with the same defaults.
// agy plugins have no option form, so they are read from config.json.
export const DEFAULTS = {
  // savvy-progress
  language: 'auto', // auto | en | ru | he
  autoOpen: 'savvy', // savvy | any
  // filetree
  activity: 'reads and writes', // reads and writes | writes | reads | none
  glyphs: 'auto', // auto | nerd | plain
  follow: 'on',
  start: 'on',
  column: 'date', // date | age | size
  hints: 'on',
  open: '',
  edit: '',
  // cache-tax: Gemini's implicit cache lifetime and prices are not published per
  // model, so they are options here rather than constants.
  cacheTtlMinutes: 60,
  pingAfterMinutes: 50,
  // model id substring -> [input, output, cache read] in USD per million tokens
  prices: {},
}

export function config() {
  const raw = readJson(CONFIG, {})
  return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1))
  try {
    fs.renameSync(tmp, file)
  } catch {
    // Windows refuses a rename over a file another process has open; copy instead.
    fs.copyFileSync(tmp, file)
    fs.rmSync(tmp, { force: true })
  }
}

// One writer at a time per file: a directory made atomically is the lock. A lock
// older than 5 s is from a process that died and is taken over.
function withLock(file, fn) {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const until = Date.now() + 3000
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { recursive: true, force: true })
      } catch {}
      if (Date.now() > until) break
      sleepMs(15)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const safeId = id => String(id || 'none').replace(/[^A-Za-z0-9_-]/g, '_')
export const convFile = id => path.join(CONV_DIR, `${safeId(id)}.json`)

export function freshConv(id) {
  return { id, createdAt: Date.now(), savvy: null, cache: null, tree: null, parent: '' }
}

export function readConv(id) {
  return readJson(convFile(id), null) ?? freshConv(id)
}

/** Read-modify-write of one conversation's state. `fn` may mutate and/or return. */
export function updateConv(id, fn) {
  return withLock(convFile(id), () => {
    const s = readConv(id)
    const out = fn(s) ?? s
    writeJson(convFile(id), out)
    return out
  })
}

export function readGlobal() {
  return readJson(GLOBAL, {}) ?? {}
}

export function updateGlobal(fn) {
  return withLock(GLOBAL, () => {
    const g = readGlobal()
    const out = fn(g) ?? g
    writeJson(GLOBAL, out)
    return out
  })
}

export function listConvs() {
  try {
    return fs.readdirSync(CONV_DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
  } catch {
    return []
  }
}

/** The conversation the user is looking at: the status line's, else the last session started. */
export function mainConversation() {
  const g = readGlobal()
  if (g.statusConv && Date.now() - (g.statusAt ?? 0) < 15 * 60 * 1000) return g.statusConv
  return g.lastSession || process.env.ANTIGRAVITY_CONVERSATION_ID || ''
}

/** A hook's conversation is a subagent's when it is not the main one and a main one is known. */
export function isSubagent(conversationId) {
  const main = mainConversation()
  if (!conversationId || !main || conversationId === main) return false
  const s = readJson(convFile(conversationId), null)
  return Boolean(s?.parent) || readConv(main).savvy?.agents?.some(a => a.id === conversationId) || false
}

export async function readStdin() {
  if (process.stdin.isTTY) return {}
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  try {
    return raw.trim() ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function out(obj) {
  process.stdout.write(JSON.stringify(obj ?? {}))
}

/** A system message shown to the user as markdown that the model never reads. */
export function userNote(markdown) {
  return { systemMessage: { systemMessage: '', metadata: { user_markdown: markdown } } }
}

// ---- transcript: the stand-in for turn.step / turn.complete usage ----------

export function transcriptOf(conversationId, given) {
  if (given && fs.existsSync(given)) return given
  const p = path.join(AGY_DIR, 'brain', String(conversationId), '.system_generated', 'logs', 'transcript_full.jsonl')
  return fs.existsSync(p) ? p : given || p
}

/** Each model request of a conversation: when, which model, and its tokens. */
export function modelSteps(file) {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { steps: [], compactedAt: 0 }
  }
  const steps = []
  let compactedAt = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let j
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(j.created_at ?? '') || 0
    if (/CHECKPOINT|COMPACT/i.test(String(j.type ?? ''))) compactedAt = at
    if (typeof j.input_tokens !== 'number' && typeof j.output_tokens !== 'number') continue
    steps.push({
      at,
      index: j.step_index ?? steps.length,
      model: String(j.model ?? ''),
      input: Number(j.input_tokens ?? 0),
      cacheRead: Number(j.cache_read_tokens ?? 0),
      output: Number(j.output_tokens ?? 0) + Number(j.thinking_tokens ?? 0),
    })
  }
  return { steps, compactedAt }
}

/** [input, output, cache read] USD per million tokens for a model, from the `prices` option. */
export function priceOf(model, cfg = config()) {
  const id = String(model ?? '').toLowerCase().replace(/[\s.()]+/g, '-')
  for (const [family, row] of Object.entries(cfg.prices ?? {})) {
    if (Array.isArray(row) && row.length >= 3 && id.includes(family.toLowerCase())) return row.map(Number)
  }
  return null
}

export const fmtTok = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(Math.round(n || 0)))
export const fmtUsd = usd => (usd == null || !Number.isFinite(usd) ? 'n/a' : '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2)))

export function posix(p) {
  return String(p ?? '').replace(/\\/g, '/')
}
