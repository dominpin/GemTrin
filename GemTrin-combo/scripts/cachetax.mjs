// cache-tax: keeps the prompt cache warm through pauses and stops the costly
// "cold" send. Ported from hooks/cachetax/register.ts.
//
// Claude Code -> agy:
//   turn.step / turn.complete usage -> PostInvocation / Stop hooks, tokens read from
//                                      the conversation's transcript_full.jsonl
//   prompt.submit { drop }          -> PreInvocation (first call of a turn):
//                                      errorMessage + terminationBehavior "terminate"
//   classic.SessionStart resume     -> SessionStart, seeded from the transcript
//   classic.PostModelSwitch         -> PreInvocation sees a new modelName
//   session.compact                 -> a CHECKPOINT/COMPACT step in the transcript
//   $.model.fork ping               -> `agy --conversation <id> -p <ping>` run by the
//                                      MCP server's timer (see README: it is added
//                                      to the conversation, agy has no fork)
//   $.store / $.clock               -> JSON state files / the MCP server's timer
//   /keepwarm, /cache-tax           -> skills that run command.mjs
//
// Gemini's cache reads are `cache_read_tokens`; there is no separate cache-write
// price, so a cold send costs the context at the plain input rate instead of the
// cache-read rate. Prices come from the `prices` option; without one, n/a.

import { spawn } from 'node:child_process'
import { config, fmtTok, fmtUsd, modelSteps, priceOf, readConv, readGlobal, transcriptOf, updateConv, updateGlobal, userNote, listConvs } from './common.mjs'
import { MARK, paint, palette } from './theme.mjs'

const MIN_PING_MS = 60 * 1000
const MAX_RETRIES = 3
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const BIG_TOKENS = 50000
export const PING_PROMPT = 'Reply with the single word: warm'

const ttl = (cfg = config()) => Math.max(1, Number(cfg.cacheTtlMinutes) || 60) * 60 * 1000
const pingAfter = (cfg = config()) => Math.min(ttl(cfg) - MIN_PING_MS, Math.max(1, Number(cfg.pingAfterMinutes) || 50) * 60 * 1000)

export function parseDuration(text) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(String(text).trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

export function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

export function fresh() {
  return {
    deadline: 0, every: 0, lastRequestAt: 0, lastModel: null, ctx: 0, compacted: false, compactedAt: 0, ackedAt: 0,
    coldWritePending: false, misses: [], last: null, stopped: null, waitForTurn: false, retries: 0, retryReason: '',
    inFlight: 0, nextPingAt: 0, turnStartAt: 0, turnStartCtx: 0, cwd: '',
  }
}

const cacheOf = s => (s.cache = { ...fresh(), ...(s.cache ?? {}) })
const everyOf = c => c.every || pingAfter()

export function isCold(c, now, cfg = config()) {
  return c.lastRequestAt > 0 && !c.compacted && now - c.lastRequestAt >= ttl(cfg)
}

const coldUsd = c => {
  const p = priceOf(c.lastModel)
  return p ? (c.ctx * p[0]) / 1e6 : null
}
const warmUsd = c => {
  const p = priceOf(c.lastModel)
  return p ? (c.ctx * p[2]) / 1e6 : null
}

/** Reads at the cache rate that cost as much as one cold send of the same context. */
function breakEvenPings(c) {
  const p = priceOf(c.lastModel)
  if (!p || !p[2] || c.ctx <= 0) return null
  return Math.floor(p[0] / p[2])
}

export function guardText(c, now) {
  const p = priceOf(c.lastModel)
  const rate = p ? `$${p[0]}/MTok` : 'the input rate'
  const warm = warmUsd(c)
  return `the prompt cache went cold ${fmtDuration(now - c.lastRequestAt - ttl())} ago. Sending this re-reads ` +
    `up to ${c.ctx.toLocaleString('en-US')} tokens uncached at ${rate} = ${fmtUsd(coldUsd(c))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

export function statusText(c, now) {
  if (c.stopped) return `keepwarm stopped: ${c.stopped}`
  if (!c.deadline) return undefined
  const pingText = c.last ? ` · last ping read ${fmtTok(c.last.read)} ${fmtUsd(c.last.usd)}` : ''
  const nextText = !c.lastRequestAt ? ' · waiting for the first turn'
    : c.compacted ? ' · waiting for the first turn after compaction'
    : isCold(c, now) ? ` · cold now, first ping ${fmtDuration(everyOf(c))} after the next turn`
    : c.waitForTurn ? ' · nothing to fork yet, first ping after the next turn'
    : c.retries ? ` · API busy, ping retry ${c.retries} of ${MAX_RETRIES}`
    : ` · ping in ${fmtDuration(Math.max(0, (c.nextPingAt || c.lastRequestAt + everyOf(c)) - now))}`
  return `keepwarm ${fmtDuration(c.deadline - now)} left${nextText}${pingText}`
}

function stopWindow(c, why) {
  c.deadline = 0
  c.every = 0
  c.stopped = why
  c.retries = 0
  c.nextPingAt = 0
}

function startWindow(c, windowMs, every, now) {
  c.every = every === pingAfter() ? 0 : every
  c.deadline = now + windowMs
  c.stopped = null
  c.retries = 0
  c.nextPingAt = 0
}

function armedText(c, now, windowMs) {
  if (isCold(c, now)) return `keepwarm on for ${fmtDuration(windowMs)}. The cache is cold now, so the first ping comes ${fmtDuration(everyOf(c))} after the next turn`
  return `keepwarm on for ${fmtDuration(windowMs)}, a ping ${fmtDuration(everyOf(c))} after each idle stretch keeps the cache read, not re-sent`
}

/** Tokens of the conversation's latest request: the live context. */
function seedFromTranscript(c, conversationId, transcript) {
  const { steps, compactedAt } = modelSteps(transcriptOf(conversationId, transcript))
  if (compactedAt && compactedAt > c.compactedAt) {
    c.compactedAt = compactedAt
    if (!steps.length || steps[steps.length - 1].at <= compactedAt) {
      c.compacted = true
      c.ctx = 0
      c.ackedAt = 0
    }
  }
  if (!steps.length) return steps
  const last = steps[steps.length - 1]
  if (last.model) c.lastModel = last.model
  if (!c.compacted || last.at > c.compactedAt) {
    c.ctx = last.input + last.cacheRead
    c.compacted = false
  }
  return steps
}

// ---- hooks ---------------------------------------------------------------------

export function sessionStart(conversationId, payload) {
  const now = Date.now()
  const g = readGlobal()
  const notes = []
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    c.cwd = payload.cwd || c.cwd
    // A window belongs to the session that armed it; expired ones are cleared.
    if (c.deadline && c.deadline <= now) stopWindow(c, null)
    const steps = seedFromTranscript(c, conversationId, payload.transcriptPath)
    if (!c.lastModel) c.lastModel = String(payload.modelName ?? '') || null
    if (steps.length) {
      // A resumed conversation: its clock is the last request's.
      c.lastRequestAt = steps[steps.length - 1].at
      if (isCold(c, now) && c.ctx >= BIG_TOKENS) {
        notes.push(`cache-tax: resuming cold. The first message re-reads ${c.ctx.toLocaleString('en-US')} tokens, about ${fmtUsd(coldUsd(c))}. /clear and paste a summary if you only need the conclusions.`)
      }
    }
    // Always means a fresh default window every session.
    if (g.always === true) startWindow(c, DEFAULT_WINDOW_MS, pingAfter(), now)
  })
  return notes
}

/** Before each model call. On the first call of a turn: the cold guard and the model-switch note. */
export function preInvocation(conversationId, payload) {
  const now = Date.now()
  const g = readGlobal()
  const guard = g.guard === 'warn' ? 'warn' : 'refuse'
  const inject = []
  let terminate = false
  const first = Number(payload.invocationNum ?? 0) === 0
  const text = String(payload.lastUserInput ?? '')
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    if (c.inFlight) return // our own ping
    const model = String(payload.modelName ?? '')
    if (model && c.lastModel && model !== c.lastModel) {
      const note = modelSwitchText({ from_model: c.lastModel, to_model: model, context_tokens: c.ctx, prompt_cache_warm: c.lastRequestAt > 0 && !isCold(c, now), ttl: fmtDuration(ttl()), usd: priceOf(model) ? (c.ctx * priceOf(model)[0]) / 1e6 : null })
      if (note) inject.push(userNote(`cache-tax: ${note}`))
    }
    if (model) c.lastModel = model
    if (!first) return
    c.turnStartAt = now
    c.turnStartCtx = c.ctx
    if (text.trimStart().startsWith('/')) return
    if (!isCold(c, now) || c.ctx < BIG_TOKENS) return
    if (guard === 'warn') {
      inject.push(userNote(`cache-tax: ${guardText(c, now)} Sending anyway; keepwarm will hold the cache for ${fmtDuration(AUTO_WARM_MS)} once it lands.`))
      c.coldWritePending = true
      return
    }
    if (c.ackedAt === c.lastRequestAt) {
      c.ackedAt = 0
      c.coldWritePending = true
      return
    }
    c.ackedAt = c.lastRequestAt
    inject.push({ errorMessage: { userMessage: `cache-tax: ${guardText(c, now)} Send it again to pay it, and keepwarm will then hold the cache for ${fmtDuration(AUTO_WARM_MS)}. Or /clear and start from a note.` } })
    terminate = true
  })
  return { inject, terminate }
}

/** After each model call: the request clock and the live context. */
export function postInvocation(conversationId, payload) {
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    if (c.inFlight) return
    c.lastRequestAt = Date.now()
    seedFromTranscript(c, conversationId, payload.transcriptPath)
  })
}

/** The turn is over: price a cold send that happened, and arm keepwarm after one. */
export function turnComplete(conversationId, payload) {
  const now = Date.now()
  const notes = []
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    if (c.inFlight) return
    if (c.deadline && now >= c.deadline) stopWindow(c, null)
    const prev = c.turnStartCtx || 0
    const steps = seedFromTranscript(c, conversationId, payload.transcriptPath).filter(st => st.at >= (c.turnStartAt || now) - 2000)
    if (steps.length && payload.terminationReason !== 'USER_CANCELED') c.lastRequestAt = Math.max(c.lastRequestAt, steps[steps.length - 1].at || now)
    c.compacted = c.compacted && !steps.length
    c.waitForTurn = false
    c.ackedAt = 0
    const firstStep = steps[0]
    if (firstStep) {
      // A cold comeback reads little from the cache and sends the old context uncached.
      const full = prev > 20000 && firstStep.input >= 0.5 * prev
      if (full || c.coldWritePending) {
        const price = priceOf(firstStep.model || c.lastModel)
        const usd = price ? ((firstStep.input * (price[0] - price[2])) / 1e6) : null
        c.misses.push({ at: now, tokens: firstStep.input, usd })
        if (c.deadline < now + AUTO_WARM_MS) {
          startWindow(c, AUTO_WARM_MS, everyOf(c), now)
          notes.push(`cache-tax: cold send of ${fmtTok(firstStep.input)} uncached tokens paid (${fmtUsd(usd)}). Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.`)
        }
      }
    }
    c.coldWritePending = false
  })
  return notes
}

// Every model keeps its own cache, so changing model re-sends the whole context.
export function modelSwitchText(e) {
  if (e.source === 'resume' || e.from_model === e.to_model) return null
  if (!e.prompt_cache_warm || e.context_tokens <= 0) return null
  return `switched ${e.from_model} → ${e.to_model} while the ${e.ttl} cache was warm. The next request re-reads ` +
    `${fmtTok(e.context_tokens)} tokens uncached on the new model, about ${fmtUsd(e.usd)}. Worth it only if the new model is needed now.`
}

// ---- commands --------------------------------------------------------------------

export function keepwarm(conversationId, argText) {
  const words = String(argText ?? '').trim().split(/\s+/).filter(Boolean)
  const now = Date.now()
  let text = ''
  if (words[0] === 'always') updateGlobal(g => { g.always = true })
  if (words[0] === 'off') {
    const wasAlways = readGlobal().always === true
    updateGlobal(g => { delete g.always })
    text = wasAlways ? 'keepwarm is off, and no longer arms itself at session start' : 'keepwarm is off'
  }
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    if (words[0] === 'off') return stopWindow(c, null)
    if (words[0] === 'always') {
      startWindow(c, DEFAULT_WINDOW_MS, pingAfter(), now)
      const cold = isCold(c, now) ? `. The cache is cold now, so the first ping comes ${fmtDuration(everyOf(c))} after the next turn` : ''
      text = `keepwarm always on: every session starts with a ${fmtDuration(DEFAULT_WINDOW_MS)} window; /keepwarm off turns it off for good${cold}`
      return
    }
    if (!words.length) {
      startWindow(c, DEFAULT_WINDOW_MS, pingAfter(), now)
      text = armedText(c, now, DEFAULT_WINDOW_MS)
      return
    }
    if (words[0] === 'status') {
      text = statusText(c, now) ?? 'keepwarm is off'
      return
    }
    const window = parseDuration(words[0])
    if (!window) {
      text = 'keepwarm takes a window such as 6h or 90m, or always, off, or status'
      return
    }
    // "every 2m" is a testing knob and lasts only for the window it was given with.
    let every = pingAfter()
    if (words[1] === 'every') {
      const period = parseDuration(words[2] ?? '')
      if (period == null || period < MIN_PING_MS || period >= ttl()) {
        text = `every takes a period from 1m to ${fmtDuration(ttl() - MIN_PING_MS)}`
        return
      }
      every = period
    }
    startWindow(c, window, every, now)
    text = armedText(c, now, window)
  })
  return text
}

export function cacheTax(conversationId, argText) {
  const words = String(argText ?? '').trim().split(/\s+/).filter(Boolean)
  if (words[0] === 'guard') {
    if (words[1] !== 'warn' && words[1] !== 'refuse') return '/cache-tax guard takes warn or refuse'
    updateGlobal(g => { g.guard = words[1] })
    return words[1] === 'refuse' ? 'guard set to refuse once: a cold send is dropped with its price, the resend goes through' : 'guard set to warn: a cold send goes through with its price shown'
  }
  return card(readConv(conversationId), Date.now())
}

export function card(s, now) {
  const c = { ...fresh(), ...(s.cache ?? {}) }
  const g = readGlobal()
  const always = g.always === true
  const lines = [`${c.lastModel ?? 'model not seen yet'}`]
  if (c.compacted) lines.push('state       reset by compaction, waiting for the first turn')
  else if (!c.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(c, now)) lines.push(`state       COLD, last request ${fmtDuration(now - c.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(c.lastRequestAt + ttl() - now)} left`)
  lines.push(`context     ${c.ctx.toLocaleString('en-US')} tokens`)
  lines.push(`cold cost   ${fmtUsd(coldUsd(c))} to re-send it uncached (warm turn ${fmtUsd(warmUsd(c))})`)
  const idle = always ? 'off until the next session start, which arms 6h00m (always)' : 'off (/keepwarm to arm it for 6h00m)'
  lines.push(`keepwarm    ${c.deadline ? (statusText(c, now) ?? '').replace(/^keepwarm /, 'on, ') + (always ? ' (always)' : '') : c.stopped ? `stopped, ${c.stopped}${always ? ' (always)' : ''}` : idle}`)
  const pings = breakEvenPings(c)
  if (pings != null) lines.push(`break-even  up to ${pings} pings at the read rate cost one cold send, about ${fmtDuration(pings * everyOf(c))} of idle at one ping per ${fmtDuration(everyOf(c))}`)
  lines.push(`guard       ${g.guard === 'warn' ? 'warn only (/cache-tax guard refuse to be stopped once)' : 'refuse once (/cache-tax guard warn to only show the price)'}`)
  const paid = c.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(`session     ${c.misses.length} cold send${c.misses.length === 1 ? '' : 's'} paid, ${fmtUsd(c.misses.some(m => m.usd != null) ? paid : null)}`)
  return lines.join('\n')
}

/** The band row: marker and name, the state in its colour, the detail dimmed. */
export function bandRow(s, now = Date.now()) {
  const c = { ...fresh(), ...(s?.cache ?? {}) }
  const text = statusText(c, now)
  if (!text || (c.deadline && now >= c.deadline)) return null
  const state = c.stopped ? 'stopped' : !c.lastRequestAt || c.compacted ? 'unknown' : isCold(c, now) ? 'cold' : 'warm'
  const p = palette()
  const color = state === 'warm' ? p.success : state === 'cold' ? p.warning : p.muted
  return `${paint(`${MARK} `, { color })}cache-tax  ${paint(state, { color, bold: true })}  ${paint(text, { dim: true })}`
}

// ---- the ping timer (runs inside the long-lived MCP server) ----------------------

function agyExe() {
  return process.env.GEMTRIN_AGY || 'agy'
}

/** One pass over every armed window: expire it, or send the ping that is due. */
export function tick(now = Date.now(), run = runPing) {
  const cfg = config()
  for (const id of listConvs()) {
    const s = readConv(id)
    const c = s.cache
    if (!c?.deadline) continue
    if (now >= c.deadline) {
      updateConv(id, st => stopWindow(cacheOf(st), null))
      continue
    }
    if (c.inFlight && now - c.inFlight < 5 * 60 * 1000) continue
    if (!c.lastRequestAt || c.compacted || c.waitForTurn || isCold(c, now, cfg)) continue
    const due = c.nextPingAt || c.lastRequestAt + everyOf(c)
    if (now < due) continue
    // A retry that would land inside the cache's last minute is not sent.
    if (c.retries && now >= c.lastRequestAt + ttl(cfg) - MIN_PING_MS) {
      updateConv(id, st => stopWindow(cacheOf(st), st.cache.retryReason + afterRetries(st.cache.retries)))
      continue
    }
    updateConv(id, st => { cacheOf(st).inFlight = now })
    run(id, c.cwd, (ok, why) => settlePing(id, ok, why))
  }
}

const afterRetries = n => (n ? ` after ${n} ${n === 1 ? 'retry' : 'retries'}` : '')

export function runPing(id, cwd, done) {
  let child
  try {
    child = spawn(agyExe(), ['--conversation', id, '--print', PING_PROMPT, '--output-format', 'json', '--print-timeout', '120s'], { cwd: cwd || undefined, windowsHide: true, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    return done(false, `the ping failed, ${err.message}`)
  }
  let outText = ''
  child.stdout.on('data', d => { outText += d })
  child.on('error', err => done(false, `the ping failed, ${err.message}`))
  child.on('close', code => {
    let j = {}
    try { j = JSON.parse(outText) } catch {}
    if (code === 0 && j.status === 'SUCCESS') done(true)
    else done(false, `the API call failed${code ? ` (exit ${code})` : ''}`, true)
  })
}

export function settlePing(id, ok, why, retryable = true) {
  const now = Date.now()
  updateConv(id, s => {
    const c = cacheOf(s)
    c.inFlight = 0
    if (!ok) {
      const wait = MIN_PING_MS * 2 ** c.retries
      if (retryable && c.retries < MAX_RETRIES && now + wait < Math.min(c.deadline, c.lastRequestAt + ttl() - MIN_PING_MS)) {
        c.retries++
        c.retryReason = why
        c.nextPingAt = now + wait
        return
      }
      return stopWindow(c, why + afterRetries(c.retries))
    }
    const { steps } = modelSteps(transcriptOf(id))
    const last = steps[steps.length - 1]
    if (!last) {
      c.waitForTurn = true
      return
    }
    const price = priceOf(last.model || c.lastModel)
    const usd = price ? (last.input * price[0] + last.cacheRead * price[2] + last.output * price[1]) / 1e6 : null
    // A warm ping reads the prefix and sends only its own message uncached.
    const warm = last.cacheRead > 0 && last.input < 0.1 * last.cacheRead
    c.last = { at: now, read: last.cacheRead, write: last.input, usd, warm }
    c.retries = 0
    c.nextPingAt = 0
    if (!warm) return stopWindow(c, `the ping read ${fmtTok(last.cacheRead)} and sent ${fmtTok(last.input)} uncached tokens (${fmtUsd(usd)}), the cache was already gone`)
    c.lastRequestAt = now
  })
}
