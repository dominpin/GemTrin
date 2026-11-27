// savvy-progress: the progress bar of a multi-step task and the panel of
// subagents. Ported from hooks/savvy/register.tsx.
//
// Claude Code -> agy:
//   $.tool.register progress/step -> MCP tools of this plugin (mcp-server.mjs);
//                                    the PreToolUse hook on call_mcp_tool does the
//                                    work here, because only the hook knows which
//                                    conversation (main or worker) is calling.
//   agent.spawn / tool.call Agent  -> PreToolUse/PostToolUse on invoke_subagent
//   turn.step / turn.complete      -> each worker conversation's transcript and Stop
//   AbovePrompt band               -> a row of the status line (statusline.mjs)
//   the Agents pane, /agents-info  -> extra status line rows while the panel is
//                                    open, and the full panel printed by /agents-info

import path from 'node:path'
import { AGY_DIR, config, fmtTok, modelSteps, priceOf, readGlobal, readJson, transcriptOf, updateConv } from './common.mjs'
import { MARK, paint, palette, truncate } from './theme.mjs'

export const PROGRESS_TOOL = 'progress'
export const STEP_TOOL = 'step'
export const SERVER = 'gemtrin-combo_savvy'
// Added to the end of each savvy worker's brief: the same request in the brief is
// followed where a tool description alone is not.
export const STEP_BRIEF = `

Progress reporting: before any other work, call the \`${STEP_TOOL}\` tool of the ${SERVER} MCP server with \`total\` (your plan in 3-8 steps) and \`done: 0\`; call it again with \`done\` and a few-word \`note\` as each step finishes. It only draws a progress bar.`

export const PHASES = ['plan', 'design', 'delegate', 'review', 'close']
export const TIERS = ['fable', 'heavy', 'careful', 'medium', 'light']
const MAX_TASKS = 200
const MAX_AFTER = 20
const MAX_TITLE = 120

// ---- language ----------------------------------------------------------------

const STRINGS = {
  en: {
    pane: 'Agents', cost: 'Cost', tokens: 'Tokens', time: 'Time', collapse: 'Collapse', expand: 'Expand',
    running: 'Running', finished: 'Finished', planned: 'Planned', empty: 'No subagents yet.', round: 'round',
    failed: 'error', after: 'after', tokensWord: 'tokens', agentsCount: 'agents', opened: 'Agents panel opened.',
    closed: 'Agents panel closed.', done: 'Done', plan: 'Plan', design: 'Design', tasks: 'Tasks', review: 'Review',
    busy: 'running', ctx: 'ctx', dismissed: 'Progress bar dismissed.',
    tier: { light: 'light', medium: 'medium', careful: 'careful', heavy: 'heavy', fable: 'fable', other: 'other' },
  },
  ru: {
    pane: 'Агенты', cost: 'Стоимость', tokens: 'Токены', time: 'Время', collapse: 'Свернуть', expand: 'Развернуть',
    running: 'Работают', finished: 'Завершены', planned: 'Запланированы', empty: 'Субагентов пока нет.', round: 'раунд',
    failed: 'ошибка', after: 'после', tokensWord: 'токенов', agentsCount: 'агентов', opened: 'Панель агентов открыта.',
    closed: 'Панель агентов закрыта.', done: 'Готово', plan: 'План', design: 'Дизайн', tasks: 'Задачи', review: 'Ревью',
    busy: 'в работе', ctx: 'ctx', dismissed: 'Полоса прогресса скрыта.',
    tier: { light: 'light', medium: 'medium', careful: 'careful', heavy: 'heavy', fable: 'fable', other: 'other' },
  },
  he: {
    pane: 'סוכנים', cost: 'עלות', tokens: 'טוקנים', time: 'זמן', collapse: 'כיווץ', expand: 'הרחבה',
    running: 'פועלים', finished: 'הסתיימו', planned: 'מתוכננים', empty: 'עדיין אין סוכנים.', round: 'סבב',
    failed: 'שגיאה', after: 'אחרי', tokensWord: 'טוקנים', agentsCount: 'סוכנים', opened: 'חלונית הסוכנים נפתחה.',
    closed: 'חלונית הסוכנים נסגרה.', done: 'הושלם', plan: 'תכנון', design: 'עיצוב', tasks: 'משימות', review: 'בדיקה',
    busy: 'בעבודה', ctx: 'הקשר', dismissed: 'פס ההתקדמות הוסתר.',
    tier: { light: 'קל', medium: 'בינוני', careful: 'זהיר', heavy: 'כבד', fable: 'פייבל', other: 'אחר' },
  },
}

const isRussian = v => typeof v === 'string' && /^(ru|russian|рус)/i.test(v.trim())
const isHebrew = v => typeof v === 'string' && /^(he|iw|hebrew|עברית)/i.test(v.trim())
const langOf = v => (isHebrew(v) ? 'he' : isRussian(v) ? 'ru' : 'en')

// The `language` option, else agy's own `language` setting, else the locale
// (LC_ALL / LC_MESSAGES / LANG, or Windows' display locale).
export function lang(cfg = config()) {
  if (['en', 'ru', 'he'].includes(cfg.language)) return cfg.language
  const settings = readJson(path.join(AGY_DIR, 'settings.json'), {}) ?? {}
  if (typeof settings.language === 'string' && settings.language.trim()) return langOf(settings.language)
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale
  return langOf(locale)
}
export const tr = () => STRINGS[lang()]
const tierWord = tier => tr().tier[tier] ?? tier

// ---- the flow ------------------------------------------------------------------

const clip = (s, max) => (s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s)
const norm = s => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export const blank = () => ({ title: 'savvy-flow', total: 0, done: 0, running: 0, phase: 'plan', isFinished: false, tasks: [] })

const isNewFlow = (prev, input) => !prev || prev.isFinished || (input.title !== undefined && clip(String(input.title).trim(), MAX_TITLE) !== prev.title)

const tierName = v => {
  const t = String(v).replace(/^savvy-/, '').trim().toLowerCase()
  return TIERS.includes(t) ? t : ''
}

const cleanTasks = tasks =>
  Array.isArray(tasks)
    ? tasks
        .filter(t => String(t?.title ?? '').trim())
        .slice(0, MAX_TASKS)
        .map(t => ({
          title: String(t.title).trim(),
          tier: tierName(t.tier ?? ''),
          after: (Array.isArray(t.after) ? t.after : []).filter(n => Number.isInteger(n) && n > 0).slice(0, MAX_AFTER),
        }))
    : undefined

export function merge(prev, input) {
  const base = isNewFlow(prev, input) || !prev ? blank() : { ...blank(), ...prev }
  const tasks = cleanTasks(input.tasks) ?? base.tasks
  const total = Math.min(MAX_TASKS, Math.max(0, Math.round(input.total ?? (input.tasks ? tasks.length : base.total))))
  const done = Math.min(total || Infinity, Math.max(0, Math.round(input.done ?? base.done)))
  const phase = input.phase && PHASES.includes(input.phase) ? input.phase : base.phase
  return {
    ...base,
    title: clip(String(input.title ?? '').trim() || base.title, MAX_TITLE),
    total,
    done,
    phase: input.finished ? 'close' : phase,
    isFinished: input.finished === true,
    tasks,
  }
}

export function label(f, lv) {
  const s = tr()
  if (f.isFinished) return s.done
  if (f.phase === 'plan') return s.plan
  if (f.phase === 'design') return s.design
  const count = f.total ? `${lv.done}/${f.total}` : `${f.running} ${s.busy}`
  return `${f.phase === 'review' ? s.review : s.tasks} ${count}`
}

// done = accepted or finished workers, partial = running workers' own steps, running = the faint layer.
export function liveOf(f, list) {
  const savvy = list.filter(a => String(a.type).startsWith('savvy-'))
  const titles = new Set((f.tasks ?? []).map(t => norm(t.title)).filter(Boolean))
  const mine = a => (titles.size ? titles.has(norm(a.description)) : true)
  const finished = new Set(savvy.filter(a => a.status === 'done' && mine(a)).map(a => norm(a.description) || a.id))
  const done = Math.min(f.total || Infinity, Math.max(f.done, finished.size))
  const running = savvy.filter(a => a.status === 'running' && mine(a) && !finished.has(norm(a.description) || a.id))
  const partial = running.reduce((sum, a) => sum + (a.stepTotal ? Math.min(0.95, (a.stepDone ?? 0) / a.stepTotal) : 0), 0)
  const room = f.total ? Math.max(0, f.total - done) : 0
  return { done, partial: Math.min(partial, room), running: Math.min(running.length, room) }
}

export const ratio = (f, lv) => (f.isFinished ? 1 : f.total ? Math.min(1, (lv.done + lv.partial) / f.total) : 0)

export function barText(f, lv, width) {
  const filled = Math.round(width * ratio(f, lv))
  const busy = f.total && !f.isFinished ? Math.round(width * Math.min(1, (lv.done + lv.partial + lv.running) / f.total)) - filled : 0
  return '█'.repeat(filled) + '▒'.repeat(Math.max(0, busy)) + '░'.repeat(Math.max(0, width - filled - Math.max(0, busy)))
}

const savvyOf = s => (s.savvy ??= { flow: null, agents: [], panel: { isCompact: false, isDoneCollapsed: false, autoOpenedFor: '', isOpen: false }, pending: [] })

function autoOpen(sv, key) {
  if (sv.panel.autoOpenedFor === key) return
  sv.panel.autoOpenedFor = key
  sv.panel.isOpen = true
}

// ---- the tools, run from the PreToolUse hook on call_mcp_tool -------------------

/** The `progress` tool. Only the main session reports the flow. */
export function progressCall(conversationId, input, isWorker) {
  if (isWorker) return 'ignored: only the main session reports the flow'
  let result = ''
  updateConv(conversationId, s => {
    const sv = savvyOf(s)
    if (isNewFlow(sv.flow, input) && input.title !== undefined) {
      // A new flow starts with a clean list; agents still running stay.
      sv.agents = sv.agents.filter(a => a.status === 'running')
    }
    sv.flow = merge(sv.flow, input)
    if (input.tasks?.length) autoOpen(sv, sv.flow.title)
    result = `ok: ${label(sv.flow, { done: sv.flow.done, partial: 0, running: 0 })}`
  })
  return result
}

/** The `step` tool: a worker's own progress, on its row in the main session's panel. */
export function stepCall(conversationId, input, parentId) {
  if (!parentId) return 'ignored: only subagents report steps'
  let matched = false
  updateConv(parentId, s => {
    const sv = savvyOf(s)
    sv.agents = sv.agents.map(a => {
      if (a.id !== conversationId) return a
      matched = true
      const total = Math.max(0, Math.round(input.total ?? a.stepTotal ?? 0))
      const done = Math.max(0, Math.round(input.done ?? a.stepDone ?? 0))
      return { ...a, stepTotal: total, stepDone: total ? Math.min(total, done) : done, stepNote: String(input.note ?? '').trim() || undefined }
    })
  })
  return matched ? 'ok' : `ignored: no panel row for agent ${conversationId}`
}

// ---- subagents -------------------------------------------------------------------

const PROMPT_KEYS = ['Prompt', 'prompt', 'Task', 'task', 'Instructions', 'instructions', 'Message', 'message']
const TYPE_KEYS = ['SubagentType', 'subagentType', 'subagent_type', 'AgentType', 'agentType', 'Type', 'type', 'Agent', 'agent', 'Role', 'role']
const DESC_KEYS = ['Description', 'description', 'Title', 'title', 'TaskName', 'Name', 'name', 'toolSummary']

/** The worker specs inside an invoke_subagent call, wherever its schema puts them. */
export function specsOf(args) {
  const found = []
  const walk = (node, at) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, [...at, i]))
    const promptKey = PROMPT_KEYS.find(k => typeof node[k] === 'string')
    if (promptKey) {
      const pick = keys => String(keys.map(k => node[k]).find(v => typeof v === 'string' && v.trim()) ?? '')
      found.push({ at, promptKey, prompt: node[promptKey], type: pick(TYPE_KEYS), description: pick(DESC_KEYS) || node[promptKey].slice(0, 60) })
    }
    for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') walk(v, [...at, k])
  }
  walk(args, [])
  return found
}

/** invoke_subagent from the main session: queue the specs, brief savvy workers, move the faint layer. Returns args to overwrite, or null. */
export function subagentPre(conversationId, args) {
  const specs = specsOf(args)
  let overwrite = null
  const unbriefed = specs.filter(sp => sp.type.startsWith('savvy-') && !sp.prompt.includes(STEP_TOOL))
  if (unbriefed.length) {
    const copy = structuredClone(args)
    for (const sp of unbriefed) {
      let node = copy
      for (const k of sp.at) node = node[k]
      node[sp.promptKey] = sp.prompt + STEP_BRIEF
    }
    overwrite = {}
    for (const sp of unbriefed) overwrite[sp.at[0] ?? sp.promptKey] = copy[sp.at[0] ?? sp.promptKey]
  }
  const savvyCount = specs.filter(sp => sp.type.startsWith('savvy-')).length
  updateConv(conversationId, s => {
    const sv = savvyOf(s)
    sv.pending = [...sv.pending, ...specs.map(sp => ({ type: sp.type, description: sp.description, at: Date.now() }))].slice(-50)
    if (savvyCount) {
      const base = sv.flow && !sv.flow.isFinished ? { ...blank(), ...sv.flow } : blank()
      sv.flow = { ...base, running: base.running + savvyCount, phase: base.phase === 'plan' ? 'delegate' : base.phase }
    }
  })
  return overwrite
}

export function subagentPost(conversationId, args) {
  const savvyCount = specsOf(args).filter(sp => sp.type.startsWith('savvy-')).length
  if (!savvyCount) return
  updateConv(conversationId, s => {
    const sv = savvyOf(s)
    if (sv.flow) sv.flow = { ...sv.flow, running: Math.max(0, sv.flow.running - savvyCount) }
  })
}

/** A hook event from a worker's conversation: its row appears, counts steps, and ends with Stop. */
export function workerEvent(parentId, workerId, event, payload) {
  const cfg = config()
  updateConv(parentId, s => {
    const sv = savvyOf(s)
    let run = sv.agents.find(a => a.id === workerId)
    if (!run) {
      const spec = sv.pending.shift() ?? { type: '', description: '' }
      const round = 1 + sv.agents.filter(a => spec.description && norm(a.description) === norm(spec.description)).length
      run = { id: workerId, type: spec.type || 'subagent', description: spec.description, model: String(payload.modelName ?? ''), status: 'running', startedAt: Date.now(), contextTokens: 0, contextMax: 0, tokens: 0, costUsd: null, steps: 0, round }
      sv.agents = [...sv.agents.filter(a => a.id !== workerId), run].slice(-200)
      if (run.type.startsWith('savvy-')) autoOpen(sv, sv.flow && !sv.flow.isFinished ? sv.flow.title : 'savvy-flow')
      else if (cfg.autoOpen === 'any') autoOpen(sv, 'any-agent')
    }
    if (event === 'PostToolUse') run.steps += 1
    if (event === 'PostInvocation' || event === 'Stop') Object.assign(run, usageOf(workerId, payload.transcriptPath, cfg))
    if (event === 'Stop') {
      run.status = payload.terminationReason === 'NO_TOOL_CALL' || payload.terminationReason === 'TERMINAL_STEP_TYPE' ? 'done' : 'failed'
      run.endedAt = Date.now()
    } else if (run.status !== 'running' && event === 'PreInvocation') {
      run.status = 'running'
      run.endedAt = undefined
    }
  })
}

/** Live context, tokens and cost of a worker, from its transcript. */
export function usageOf(workerId, transcript, cfg = config()) {
  const { steps } = modelSteps(transcriptOf(workerId, transcript))
  if (!steps.length) return {}
  const last = steps[steps.length - 1]
  const price = priceOf(last.model, cfg)
  const tokens = steps.reduce((n, st) => n + st.input + st.cacheRead + st.output, 0)
  const costUsd = price ? steps.reduce((n, st) => n + (st.input * price[0] + st.output * price[1] + st.cacheRead * price[2]) / 1e6, 0) : null
  const window = readGlobal().contextWindow || 1_048_576
  return { model: last.model || undefined, contextTokens: last.input + last.cacheRead + last.output, contextMax: window, tokens, costUsd }
}

export function dismiss(conversationId) {
  updateConv(conversationId, s => {
    savvyOf(s).flow = null
  })
  return tr().dismissed
}

export function togglePanel(conversationId, how) {
  let open = false
  updateConv(conversationId, s => {
    const sv = savvyOf(s)
    if (how === 'open') sv.panel.isOpen = true
    else if (how === 'compact') sv.panel.isCompact = !sv.panel.isCompact
    else if (how === 'done') sv.panel.isDoneCollapsed = !sv.panel.isDoneCollapsed
    else sv.panel.isOpen = !sv.panel.isOpen
    open = sv.panel.isOpen
  })
  return open ? tr().opened : tr().closed
}

// ---- drawing ---------------------------------------------------------------------

const TIER_COLOR = { fable: '#7F77DD', heavy: '#D85A30', careful: '#BA7517', medium: '#378ADD', light: '#1D9E75', other: '#888780' }
const colorOf = tier => TIER_COLOR[tier] ?? '#888780'
const tierOf = type => {
  const bare = String(type).replace(/^[^:]*:/, '')
  const t = bare.replace(/^savvy-/, '').toLowerCase()
  return Object.hasOwn(TIER_COLOR, t) && bare.startsWith('savvy-') ? t : 'other'
}
const STATUS_GLYPH = { running: '●', done: '✓', failed: '✗', planned: '◷' }
const fmtCost = usd => (usd == null ? '—' : `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`)
const fmtTime = ms => {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
const elapsed = (a, at) => (a.endedAt ?? Math.max(at, a.startedAt)) - a.startedAt
const ctxOf = a => (a.contextMax ? Math.min(100, Math.round((a.contextTokens / a.contextMax) * 100)) : 0)
const progressOf = a => (a.status === 'done' ? 1 : a.stepTotal ? Math.min(1, (a.stepDone ?? 0) / a.stepTotal) : null)
const ctxBar = (pct, width) => {
  const filled = Math.round((width * pct) / 100)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
}

function plannedOf(f, list) {
  if (!f || f.isFinished) return []
  const started = new Set(list.map(a => norm(a.description)))
  return (f.tasks ?? []).map((t, i) => ({ ...t, n: i + 1 })).filter(t => !started.has(norm(t.title)))
}

function totals(list, at, subagentUsd) {
  const perRow = list.some(a => a.costUsd != null) ? list.reduce((s, a) => s + (a.costUsd ?? 0), 0) : null
  const tokens = list.reduce((s, a) => s + a.tokens, 0)
  const start = Math.min(...list.map(a => a.startedAt))
  const end = Math.max(...list.map(a => a.endedAt ?? Math.max(at, a.startedAt)))
  // The CLI's own estimate of what subagents cost, when the status line has seen one.
  return { cost: typeof subagentUsd === 'number' ? subagentUsd : perRow, tokens, time: list.length ? end - start : 0 }
}

/** The band row: marker and title, the bar in the accent, the count bold, the rest dimmed. */
export function bandRow(state, cols = 100) {
  const sv = state?.savvy
  const f = sv?.flow
  if (!f) return null
  const list = sv.agents ?? []
  const lv = liveOf(f, list)
  const pal = palette()
  const tone = f.isFinished ? pal.success : pal.accent
  const titleW = Math.max(8, Math.min(30, f.title.length + 2, Math.floor(cols / 3)))
  const width = Math.max(6, Math.min(40, cols - titleW - 32))
  const crew = list.length + plannedOf(f, list).length
  const percent = `${Math.round(ratio(f, lv) * 100)}%`
  const title = truncate(f.title, titleW - 2).padEnd(titleW - 2)
  return [paint(`${MARK} `, { color: tone }) + title, paint(barText(f, lv, width), { color: tone }), paint(label(f, lv), { bold: true }), paint(percent, { dim: true }), paint('▣', { color: pal.accent }) + ` ×${crew}`].join('  ')
}

function rowLines(a, at, barW) {
  const s = tr()
  const pal = palette()
  const tier = tierOf(a.type)
  const color = colorOf(tier)
  const ctx = ctxOf(a)
  const progress = progressOf(a)
  const steps = a.stepTotal ? `${a.stepDone ?? 0}/${a.stepTotal}${a.stepNote ? ' ' + a.stepNote : ''} · ` : ''
  const glyph = paint(STATUS_GLYPH[a.status] ?? '●', { color: a.status === 'failed' ? pal.danger : a.status === 'done' ? pal.success : color })
  const meta = `${tier === 'other' ? a.type : tierWord(tier)} · ${a.model || '—'}${a.round > 1 ? ` · ${s.round} ${a.round}` : ''}${a.status === 'failed' ? ` · ${s.failed}` : ''}`
  const bar = progress === null ? paint(ctxBar(ctx, barW), { dim: true }) : paint(ctxBar(progress * 100, barW), { color })
  return [
    `${paint('▣', { color })} ${paint(a.description || a.type, { bold: true })} ${glyph}`,
    paint(`  ${meta}`, { dim: true }),
    `  ${bar} ${paint(`${steps}${s.ctx} ${ctx}% · ${fmtTok(a.contextTokens)} ≈${fmtCost(a.costUsd)} ${fmtTime(elapsed(a, at))}`, { dim: true })}`,
  ]
}

/** The Agents panel as terminal rows: the flow's title, totals, running, finished and planned. */
export function panelLines(state, { cols = 80, compact } = {}) {
  const s = tr()
  const sv = state?.savvy ?? { agents: [], flow: null, panel: {} }
  const list = sv.agents ?? []
  const f = sv.flow
  const p = sv.panel ?? {}
  const at = Date.now()
  const running = list.filter(a => a.status === 'running').reverse()
  const finished = list.filter(a => a.status !== 'running').reverse()
  const planned = plannedOf(f, list)
  const t = totals(list, at, readGlobal().subagentUsd)
  const title = f && !f.isFinished ? f.title : ''
  const isCompact = compact ?? p.isCompact
  const out = []
  out.push(paint(`${s.pane}${title ? ` · ${title}` : ''}`, { bold: true }))
  out.push(paint(`≈${fmtCost(t.cost)} · ${fmtTok(t.tokens)} ${s.tokensWord} · ${fmtTime(t.time)}`, { dim: true }))
  if (isCompact) {
    const glyphs = [...running, ...finished].map(a => paint(STATUS_GLYPH[a.status] ?? '●', { color: colorOf(tierOf(a.type)) })).concat(planned.map(() => paint('◷', { dim: true })))
    if (glyphs.length) out.push(glyphs.join(' '))
    return out
  }
  const barW = Math.max(6, Math.min(20, cols - 34))
  if (!list.length && !planned.length) out.push(paint(s.empty, { dim: true }))
  if (running.length) out.push(paint(`${s.running} · ${running.length}`, { dim: true }))
  for (const a of running) out.push(...rowLines(a, at, barW))
  if (finished.length) out.push(`${p.isDoneCollapsed ? '▸' : '▾'} ${s.finished} · ${finished.length}`)
  if (!p.isDoneCollapsed) for (const a of finished) out.push(...rowLines(a, at, barW))
  if (planned.length) out.push(paint(`${s.planned} · ${planned.length}`, { dim: true }))
  for (const pl of planned) {
    const tier = pl.tier in TIER_COLOR ? pl.tier : 'other'
    out.push(paint(`${paint('▢', { color: colorOf(tier) })} ${pl.n}. ${pl.title} ◷`, { dim: true }))
    out.push(paint(`  ${tierWord(tier)}${pl.after.length ? ` · ${s.after} ${pl.after.join(', ')}` : ''}`, { dim: true }))
  }
  return out
}


