// cache-tax: stops the costly "cold" send (the keepwarm pings were dropped: agy has
// no fork, so a ping would be added to the conversation). Ported from hooks/cachetax/register.ts.
//
// Claude Code -> agy:
//   turn.step / turn.complete usage -> PostInvocation / Stop hooks, tokens read from
//                                      the conversation's transcript_full.jsonl
//   prompt.submit { drop }          -> PreInvocation (first call of a turn):
//                                      errorMessage + terminationBehavior "terminate"
//   classic.SessionStart resume     -> SessionStart, seeded from the transcript
//   classic.PostModelSwitch         -> PreInvocation sees a new modelName
//   session.compact                 -> a CHECKPOINT/COMPACT step in the transcript
//   $.store                         -> JSON state files
//   /cache-tax                      -> skill that runs command.mjs
//
// Gemini's cache reads are `cache_read_tokens`; there is no separate cache-write
// price, so a cold send costs the context at the plain input rate instead of the
// cache-read rate. Prices come from the `prices` option; without one, n/a.

import { config, fmtTok, fmtUsd, modelSteps, priceOf, readConv, readGlobal, transcriptOf, updateConv, updateGlobal, userNote } from './common.mjs'
import { MARK, paint, palette } from './theme.mjs'

const BIG_TOKENS = 50000

const ttl = (cfg = config()) => Math.max(1, Number(cfg.cacheTtlMinutes) || 60) * 60 * 1000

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

export function guardText(c, now) {
  const p = priceOf(c.lastModel)
  const rate = p ? `$${p[0]}/MTok` : 'the input rate'
  const warm = warmUsd(c)
  return `the prompt cache went cold ${fmtDuration(now - c.lastRequestAt - ttl())} ago. Sending this re-reads ` +
    `up to ${c.ctx.toLocaleString('en-US')} tokens uncached at ${rate} = ${fmtUsd(coldUsd(c))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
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
    const steps = seedFromTranscript(c, conversationId, payload.transcriptPath)
    if (!c.lastModel) c.lastModel = String(payload.modelName ?? '') || null
    if (steps.length) {
      // A resumed conversation: its clock is the last request's.
      c.lastRequestAt = steps[steps.length - 1].at
      if (isCold(c, now) && c.ctx >= BIG_TOKENS) {
        notes.push(`cache-tax: resuming cold. The first message re-reads ${c.ctx.toLocaleString('en-US')} tokens, about ${fmtUsd(coldUsd(c))}. /clear and paste a summary if you only need the conclusions.`)
      }
    }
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
      inject.push(userNote(`cache-tax: ${guardText(c, now)} Sending anyway.`))
      c.coldWritePending = true
      return
    }
    if (c.ackedAt === c.lastRequestAt) {
      c.ackedAt = 0
      c.coldWritePending = true
      return
    }
    c.ackedAt = c.lastRequestAt
    inject.push({ errorMessage: { userMessage: `cache-tax: ${guardText(c, now)} Send it again to pay it, or /clear and start from a note.` } })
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

/** The turn is over: price a cold send that happened. */
export function turnComplete(conversationId, payload) {
  const now = Date.now()
  const notes = []
  updateConv(conversationId, s => {
    const c = cacheOf(s)
    if (c.inFlight) return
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
        notes.push(`cache-tax: cold send of ${fmtTok(firstStep.input)} uncached tokens paid (${fmtUsd(usd)}).`)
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
  const lines = [`${c.lastModel ?? 'model not seen yet'}`]
  if (c.compacted) lines.push('state       reset by compaction, waiting for the first turn')
  else if (!c.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(c, now)) lines.push(`state       COLD, last request ${fmtDuration(now - c.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(c.lastRequestAt + ttl() - now)} left`)
  lines.push(`context     ${c.ctx.toLocaleString('en-US')} tokens`)
  lines.push(`cold cost   ${fmtUsd(coldUsd(c))} to re-send it uncached (warm turn ${fmtUsd(warmUsd(c))})`)
  lines.push(`guard       ${g.guard === 'warn' ? 'warn only (/cache-tax guard refuse to be stopped once)' : 'refuse once (/cache-tax guard warn to only show the price)'}`)
  const paid = c.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(`session     ${c.misses.length} cold send${c.misses.length === 1 ? '' : 's'} paid, ${fmtUsd(c.misses.some(m => m.usd != null) ? paid : null)}`)
  return lines.join('\n')
}

/** The band row: marker and name, the state in its colour, the detail dimmed. */
export function bandRow(s, now = Date.now()) {
  const c = { ...fresh(), ...(s?.cache ?? {}) }
  if (!c.lastRequestAt || c.compacted) return null
  const state = isCold(c, now) ? 'cold' : 'warm'
  const text = state === 'cold' ? `last request ${fmtDuration(now - c.lastRequestAt)} ago` : `${fmtDuration(c.lastRequestAt + ttl() - now)} left`
  const p = palette()
  const color = state === 'warm' ? p.success : state === 'cold' ? p.warning : p.muted
  return `${paint(`${MARK} `, { color })}cache-tax  ${paint(state, { color, bold: true })}  ${paint(text, { dim: true })}`
}
