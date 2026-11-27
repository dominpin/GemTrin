// filetree: the file tree, with git status and what the agent reads, writes and
// commits. Ported from hooks/filetree/*.
//
// Claude Code drew it in a docked pane with keyboard navigation, preview and a
// live shimmer. agy has no panes, so:
//   the pane, /filetree [path]     -> /filetree prints the tree (command.mjs); with
//                                     `start: on` it is shown once at session start
//   tool.call Read/Edit/Write/Bash -> PostToolUse on read_file, view_file,
//                                     write_to_file, replace_file_content, ... and
//                                     run_command (reads, writes, git actions)
//   follow Claude                  -> folders holding what the agent touched are
//                                     expanded, the latest activity is a chip
//   prompt.submit selected / @path -> PreInvocation adds the selected file to the
//                                     model's context and reveals @mentions
//   Enter / e / y / header toggles -> /filetree open|edit|copy|select|hidden|size

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config, HOME, posix, readConv, updateConv } from './common.mjs'
import { isLight, paint, palette, truncate } from './theme.mjs'

const FLASH_MS = 8 * 1000
const RECENT_MS = 30 * 60 * 1000
const MAX_ROWS = 160
const MAX_CHILDREN = 60

// ---- shell commands: git actions and read targets (from git.ts) ---------------

const GIT_VERBS = {
  commit: ['committing', 'committed', 'green'], push: ['pushing', 'pushed', 'teal'], pull: ['pulling', 'pulled', 'blue'],
  fetch: ['fetching', 'fetched', 'blue'], checkout: ['checking out', 'checked out', 'blue'], switch: ['switching', 'switched', 'blue'],
  branch: ['branching', 'branched', 'blue'], merge: ['merging', 'merged', 'purple'], rebase: ['rebasing', 'rebased', 'purple'],
  'cherry-pick': ['cherry-picking', 'cherry-picked', 'purple'], stash: ['stashing', 'stashed', 'orange'], reset: ['resetting', 'reset', 'red'],
  restore: ['restoring', 'restored', 'red'], revert: ['reverting', 'reverted', 'red'], add: ['staging', 'staged', 'green'],
  rm: ['removing', 'removed', 'red'], mv: ['moving', 'moved', 'orange'], tag: ['tagging', 'tagged', 'purple'],
  init: ['initialising', 'initialised', 'green'], clone: ['cloning', 'cloned', 'blue'],
}
const GH_VERBS = {
  'pr create': ['opening PR', 'opened PR', 'purple'], 'pr merge': ['merging PR', 'merged PR', 'purple'], 'pr checkout': ['checking out PR', 'checked out PR', 'blue'],
  'pr comment': ['commenting on PR', 'commented on PR', 'purple'], 'pr review': ['reviewing PR', 'reviewed PR', 'purple'], 'repo clone': ['cloning', 'cloned', 'blue'],
  'release create': ['releasing', 'released', 'purple'], 'issue create': ['opening issue', 'opened issue', 'purple'],
}
const READ_ONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'ls-files', 'grep', 'describe', 'config', 'remote', 'reflog', 'shortlog', 'help', 'version', 'check-ignore'])
const READERS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'fdfind', 'cat', 'head', 'tail', 'bat', 'less', 'more', 'ls', 'eza', 'tree', 'wc', 'sed', 'awk', 'jq', 'type', 'Get-Content', 'gc'])
const PATTERN_FIRST = new Set(['rg', 'grep', 'egrep', 'fgrep', 'sed', 'awk', 'jq'])

const tokenize = text => [...String(text).matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3])
const segments = command => String(command).split(/&&|\|\||;|\||\n/).map(s => tokenize(s.trim().replace(/^[({]+\s*/, '')))
const stripGlobals = tokens => {
  const t = [...tokens]
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift()
  while (['sudo', 'command', 'exec', 'env', 'nohup', 'time'].includes(t[0])) t.shift()
  return t
}
function gitVerbAt(tokens) {
  let i = 1
  while (i < tokens.length && tokens[i].startsWith('-')) i += tokens[i] === '-C' || tokens[i] === '-c' ? 2 : 1
  return i
}

export function gitActions(command) {
  const outList = []
  for (const raw of segments(command)) {
    const tokens = stripGlobals(raw)
    const head = (tokens[0] ?? '').split(/[\\/]/).pop().replace(/\.exe$/i, '')
    if (head === 'git') {
      const i = gitVerbAt(tokens)
      const verb = tokens[i] ?? ''
      if (READ_ONLY_GIT.has(verb)) continue
      const key = verb === 'checkout' && tokens.includes('--') ? 'restore' : verb
      const spec = GIT_VERBS[key]
      if (spec) outList.push({ kind: `git ${verb}`, running: spec[0], done: spec[1], tone: spec[2] })
    } else if (head === 'gh') {
      const pair = `${tokens[1] ?? ''} ${tokens[2] ?? ''}`
      const spec = GH_VERBS[pair]
      if (spec) outList.push({ kind: `gh ${pair}`, running: spec[0], done: spec[1], tone: spec[2] })
    }
  }
  return outList
}

export function resolvePath(cwd, p) {
  let s = posix(p).replace(/^["']|["']$/g, '')
  if (s === '~' || s.startsWith('~/')) s = posix(HOME) + s.slice(1)
  return posix(path.resolve(cwd || '.', s))
}

/** Files a shell command reads (cat, grep, ...), never ones it writes. */
export function readTargets(command, cwd) {
  let at = cwd
  const found = new Set()
  for (const raw of segments(command)) {
    const tokens = stripGlobals(raw)
    const head = (tokens[0] ?? '').split(/[\\/]/).pop()
    if (head === 'cd' && tokens[1]) {
      at = resolvePath(at, tokens[1])
      continue
    }
    if (!READERS.has(head)) continue
    if (head === 'sed' && tokens.some(t => /^-i/.test(t))) continue
    const args = tokens.slice(1)
    let skipPattern = PATTERN_FIRST.has(head) && !args.some(t => t === '-e' || t === '-f')
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a.startsWith('-')) {
        if (/^-(e|f|g|t|T|m|A|B|C|-glob|-type|-max-count|name|iname|maxdepth|mindepth|Path|TotalCount|Tail)$/.test(a)) i++
        continue
      }
      if (skipPattern) {
        skipPattern = false
        continue
      }
      if (/[*?<>|>]/.test(a)) continue
      found.add(resolvePath(at, a))
    }
  }
  return [...found].slice(0, 60)
}

// ---- activity, from the hooks ---------------------------------------------------

const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'read_notebook'])
const WRITE_TOOLS = new Set(['write_to_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'edit_file', 'create_file', 'edit_notebook', 'delete_file'])

const treeOf = s => (s.tree ??= { root: '', follow: true, selected: '', activity: [], touched: {}, reveal: [], showHidden: true, showSize: null, nextId: 1 })

function touch(t, files, tone, now) {
  for (const f of files) t.touched[posix(f)] = { tone, at: now }
  const keys = Object.keys(t.touched)
  if (keys.length > 400) for (const k of keys.sort((a, b) => t.touched[a].at - t.touched[b].at).slice(0, keys.length - 400)) delete t.touched[k]
}

function addActivity(t, a) {
  t.activity = [...t.activity, { id: t.nextId++, ...a }].slice(-30)
}

/** PostToolUse: what the tool read, wrote or did to the repo. */
export function toolDone(conversationId, payload) {
  const cfg = config()
  const showReads = cfg.activity.includes('reads')
  const showWrites = cfg.activity.includes('writes')
  const name = String(payload?.toolCall?.name ?? '')
  const args = payload?.toolCall?.args ?? {}
  const failed = Boolean(payload?.error)
  const now = Date.now()
  const file = args.TargetFile ?? args.AbsolutePath ?? args.Path ?? args.FilePath ?? args.file_path ?? ''
  if (READ_TOOLS.has(name)) {
    if (!showReads || failed || !file) return
    updateConv(conversationId, s => touch(treeOf(s), [resolvePath(payload.cwd, file)], 'purple', now))
  } else if (WRITE_TOOLS.has(name)) {
    if (!showWrites || failed || !file) return
    updateConv(conversationId, s => touch(treeOf(s), [resolvePath(payload.cwd, file)], 'orange', now))
  } else if (name === 'run_command') {
    const command = String(args.CommandLine ?? '')
    const cwd = String(args.Cwd || payload.cwd || '')
    const actions = gitActions(command)
    const reads = showReads && !failed ? readTargets(command, cwd).filter(p => fs.existsSync(p)) : []
    if (!actions.length && !reads.length) return
    updateConv(conversationId, s => {
      const t = treeOf(s)
      if (reads.length) touch(t, reads, 'purple', now)
      for (const a of actions) addActivity(t, { kind: a.kind, label: failed ? `${a.kind} failed` : a.done, state: failed ? 'failed' : 'done', detail: command.slice(0, 120), at: now, tone: failed ? 'red' : a.tone })
      // A commit or a change of branch touches the repo: the root takes the green.
      if (actions.length && !failed) touch(t, [posix(cwd)], 'green', now)
    })
  }
}

/** PreInvocation, first call of a turn: the selected file as context, @mentions revealed. */
export function promptContext(conversationId, payload) {
  const s = readConv(conversationId)
  const t = s.tree
  const context = []
  const text = String(payload.lastUserInput ?? '')
  const mentions = [...text.matchAll(/@([^\s"'`]+)/g)].map(m => m[1].replace(/[.,;:!?)]+$/, '')).filter(Boolean)
  const root = t?.root || posix(payload.cwd || '')
  const found = mentions.map(p => resolvePath(root, p)).filter(p => p.startsWith(root) && fs.existsSync(p))
  if (found.length) updateConv(conversationId, st => { treeOf(st).reveal = [...new Set([...found, ...treeOf(st).reveal])].slice(0, 40) })
  if (t?.selected && fs.existsSync(t.selected)) context.push(`The user has this file selected in the file tree; "this" or "it" in the prompt likely refers to it: ${t.selected}`)
  return context
}

// ---- the tree --------------------------------------------------------------------

function git(cwd, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: 8000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  return r.status === 0 ? r.stdout : null
}

const PRIORITY = ['U', 'D', 'M', 'T', 'R', 'C', 'A', '?']
const stronger = (a, b) => (!a ? b : PRIORITY.indexOf(b) < PRIORITY.indexOf(a) ? b : a)

/** Git status of every changed path under root, rolled up to folders. */
export function gitState(root) {
  const top = git(root, ['rev-parse', '--show-toplevel'])?.trim()
  if (!top) return null
  const topP = posix(path.resolve(top))
  const status = git(root, ['status', '--porcelain=v1', '-b', '--ignored=matching', '-z']) ?? ''
  const files = {}
  const ignored = new Set()
  let branch = null
  const recs = status.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]
    if (!r) continue
    if (r.startsWith('## ')) {
      const m = /^## (?:No commits yet on )?([^.\s]+)(?:\.\.\.(\S+))?(?: \[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\])?/.exec(r)
      branch = { head: m?.[1] ?? '', upstream: m?.[2] ?? '', ahead: Number(m?.[3] ?? 0), behind: Number(m?.[4] ?? 0) }
      continue
    }
    const xy = r.slice(0, 2)
    const p = posix(path.join(topP, r.slice(3))).replace(/\/$/, '')
    if (xy[0] === 'R' || xy[0] === 'C') i++
    if (xy === '!!') {
      ignored.add(p)
      continue
    }
    const code = xy === '??' ? '?' : (xy[1] !== ' ' ? xy[1] : xy[0])
    files[p] = code
  }
  const diff = {}
  const numstat = (git(root, ['diff', '--numstat', 'HEAD']) ?? git(root, ['diff', '--numstat']) ?? '').split('\n')
  for (const line of numstat) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (m) diff[posix(path.join(topP, m[3]))] = [Number(m[1]) || 0, Number(m[2]) || 0]
  }
  const dirs = {}
  for (const [p, code] of Object.entries(files)) {
    let d = path.posix.dirname(p)
    while (d.length >= topP.length) {
      dirs[d] = stronger(dirs[d], code)
      const up = path.posix.dirname(d)
      if (up === d) break
      d = up
    }
  }
  return { top: topP, branch, files, dirs, ignored, diff }
}

const GIT_COLOR = { A: '#5FBF8F', '?': '#5FBF8F', R: '#61AFEF', C: '#61AFEF', M: '#E5C07B', T: '#E5C07B', D: '#E06C75', U: '#E06C75' }
const LIGHT_GIT_COLOR = { A: '#1E7B4F', '?': '#1E7B4F', R: '#1E4FA3', C: '#1E4FA3', M: '#8A5A00', T: '#8A5A00', D: '#B42318', U: '#B42318' }
const TONE = { orange: '#f97316', green: '#4ade80', teal: '#2dd4bf', blue: '#60a5fa', purple: '#c084fc', red: '#f87171', cyan: '#22d3ee' }
const LIGHT_TONE = { orange: '#7c2d12', green: '#14532d', teal: '#134e4a', blue: '#1e3a8a', purple: '#581c87', red: '#7f1d1d', cyan: '#164e63' }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function stamp(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const p = v => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
export function age(ms, now) {
  if (!ms) return ''
  const s = (now - ms) / 1000
  if (s < 60 && s > -60) return 'now'
  if (s > 0 && s < 3600) return `${Math.floor(s / 60)}m`
  if (s > 0 && s < 86_400) return `${Math.floor(s / 3600)}h`
  if (s > 0 && s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`
  const d = new Date(ms)
  return Math.abs(s) < 365 * 86_400 ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : String(d.getFullYear())
}
export function formatSize(bytes) {
  if (bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  const units = ['K', 'M', 'G', 'T']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 100 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

function dirSize(dir, budget = { n: 20000 }) {
  let total = 0
  let list = []
  try {
    list = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of list) {
    if (--budget.n < 0) return total
    const p = path.join(dir, e.name)
    try {
      if (e.isDirectory() && !e.isSymbolicLink()) total += dirSize(p, budget)
      else total += fs.lstatSync(p).size
    } catch {}
  }
  return total
}

// auto: Nerd Font icons except on Windows, as the original decided.
const nerd = cfg => cfg.glyphs === 'nerd' || (cfg.glyphs === 'auto' && process.platform !== 'win32' && !process.env.SSH_CONNECTION)

function glyphs(cfg) {
  return nerd(cfg)
    ? { open: '\u{f47c}', closed: '\u{f460}', dirOpen: '\u{e5fe}', dirClosed: '\u{e5ff}', repo: '\u{f02a2}', file: '\u{f0214}', link: '\u{f481}', branch: '\u{f418}', act: '\u{f111}' }
    : { open: '▾', closed: '▸', dirOpen: '', dirClosed: '', repo: '', file: '', link: '↪', branch: '⑂', act: '●' }
}

/** Sets the tree's root: a path given, else the agent's folder (and then follows it). */
export function setRoot(conversationId, arg, cwd) {
  const root = arg ? resolvePath(cwd, arg) : posix(cwd)
  updateConv(conversationId, s => {
    const t = treeOf(s)
    t.root = root
    t.follow = !arg
  })
  return root
}

/** The tree as lines: header, branch or hint, rows, then the selection and the latest activity. */
export function render(conversationId, { root: rootArg, cwd, cols = 100, color = true } = {}) {
  const cfg = config()
  const s = readConv(conversationId)
  const t = treeOf(s)
  const root = posix(rootArg || (t.follow || !t.root ? cwd : t.root) || cwd)
  const now = Date.now()
  const light = isLight()
  const pal = palette()
  const g = glyphs(cfg)
  const p = (text, opts) => (color ? paint(text, opts) : text)
  const gitColors = light ? LIGHT_GIT_COLOR : GIT_COLOR
  const tones = light ? LIGHT_TONE : TONE
  const showSize = t.showSize ?? cfg.column === 'size'
  const column = showSize ? 'size' : cfg.column === 'age' ? 'age' : 'date'
  const repo = gitState(root)
  const lines = []
  const name = root.split('/').filter(Boolean).pop() || root
  lines.push(p(`Files: ${name}`, { bold: true, color: pal.accent }) + p(`  ${root}${t.follow && !rootArg ? ' (follows the cwd)' : ''}`, { dim: true }))
  if (repo?.branch) {
    const b = repo.branch
    lines.push(p(`${g.branch} ${b.head}${b.upstream ? ` → ${b.upstream}` : ''}${b.ahead ? ` ↑${b.ahead}` : ''}${b.behind ? ` ↓${b.behind}` : ''}`, { color: pal.info }))
  } else if (!repo && cfg.hints !== 'off') {
    lines.push(p('not a git repo: git status starts after git init', { dim: true, italic: true }))
  }
  // Folders opened: the root, and every folder holding something touched, changed or revealed.
  const open = new Set([root])
  const follow = cfg.follow !== 'off'
  const marks = Object.entries(t.touched).filter(([, v]) => now - v.at < RECENT_MS)
  const wanted = [...(follow ? marks.map(([k]) => k) : []), ...t.reveal, ...(repo ? Object.keys(repo.files) : []).slice(0, 80), ...(t.selected ? [t.selected] : [])]
  for (const f of wanted) {
    if (!f.startsWith(root + '/')) continue
    let d = path.posix.dirname(f)
    while (d.length > root.length) {
      open.add(d)
      d = path.posix.dirname(d)
    }
  }
  const touchedDirs = {}
  for (const [k, v] of marks) {
    let d = path.posix.dirname(k)
    while (d.length >= root.length) {
      if (!touchedDirs[d] || touchedDirs[d].at < v.at) touchedDirs[d] = v
      const up = path.posix.dirname(d)
      if (up === d) break
      d = up
    }
  }
  const rows = []
  const walk = (dir, depth) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries = entries.filter(e => e.name !== '.git' && (t.showHidden || !e.name.startsWith('.')))
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    let shown = 0
    for (const e of entries) {
      if (rows.length >= MAX_ROWS) return
      const full = posix(path.join(dir, e.name))
      const isDir = e.isDirectory()
      const interesting = open.has(full) || t.touched[full] || repo?.files[full] || full === t.selected
      if (shown >= MAX_CHILDREN && !interesting) continue
      shown++
      rows.push({ full, name: e.name, depth, isDir, isLink: e.isSymbolicLink() })
      if (isDir && open.has(full)) walk(full, depth + 1)
    }
    if (entries.length > shown) rows.push({ more: entries.length - shown, depth })
  }
  walk(root, 0)
  const rightW = column === 'date' ? 16 : column === 'size' ? 8 : 6
  for (const r of rows) {
    const indent = '  '.repeat(r.depth)
    if (r.more) {
      lines.push(p(`${indent}  … ${r.more} more`, { dim: true }))
      continue
    }
    let st = null
    try {
      st = fs.lstatSync(r.full)
    } catch {}
    const code = r.isDir ? (repo?.files[r.full] ?? repo?.dirs[r.full]) : repo?.files[r.full]
    const ignoredRow = repo && [...repo.ignored].some(ig => r.full === ig || r.full.startsWith(ig + '/'))
    const icon = r.isLink ? g.link : r.isDir ? (open.has(r.full) ? g.dirOpen : g.dirClosed) : g.file
    const chevron = r.isDir ? (open.has(r.full) ? g.open : g.closed) : ' '
    const nameColor = code ? gitColors[code] : r.isDir ? pal.accent : undefined
    const mark = t.touched[r.full] ?? (r.isDir && !open.has(r.full) ? touchedDirs[r.full] : null)
    const flashing = mark && now - mark.at < FLASH_MS
    const act = mark && now - mark.at < RECENT_MS ? ' ' + p(g.act, { color: tones[mark.tone], bold: flashing }) : ''
    const d = !r.isDir && repo?.diff[r.full]
    const diffText = d ? ' ' + p(`+${d[0]}`, { color: gitColors.A }) + p(` -${d[1]}`, { color: gitColors.D }) : ''
    const codeText = code ? ' ' + p(code === '?' ? 'U' : code, { color: gitColors[code] }) : ''
    const right = column === 'size' ? (r.isDir ? formatSize(dirSize(r.full)) : formatSize(st?.size ?? 0)) : column === 'age' ? age(st?.mtimeMs ?? 0, now) : stamp(st?.mtimeMs ?? 0)
    const sel = r.full === t.selected ? p('›', { bold: true, color: pal.accent }) : ' '
    const left = `${sel}${indent}${chevron} ${icon ? icon + ' ' : ''}`
    const label = p(truncate(r.name + (r.isDir ? '/' : ''), Math.max(8, cols - left.length - rightW - 14)), { color: nameColor, dim: Boolean(ignoredRow) && !code })
    const body = `${left}${label}${codeText}${diffText}${act}`
    const pad = Math.max(1, cols - rightW - [...body.replace(/\x1b\[[0-9;]*m/g, '')].length)
    lines.push(body + ' '.repeat(pad) + p(right.padStart(rightW), { dim: true }))
  }
  const latest = t.activity[t.activity.length - 1]
  if (t.selected || latest) {
    const parts = []
    if (t.selected) parts.push(p(`selected: ${t.selected.startsWith(root + '/') ? t.selected.slice(root.length + 1) : t.selected}`, { dim: true }))
    if (latest && now - latest.at < RECENT_MS) parts.push(p(`${g.act} ${latest.label} ${age(latest.at, now)}`, { color: tones[latest.tone] }))
    lines.push(parts.join('   '))
  }
  return lines
}

// ---- open, edit, copy, select, toggles --------------------------------------------

const WIN_OPEN = "$ErrorActionPreference = 'Stop'; [Diagnostics.Process]::Start([Diagnostics.ProcessStartInfo]@{ FileName = $env:PANE_OPEN_TARGET; UseShellExecute = $true }) | Out-Null"

function words(command) {
  const outList = []
  let word = null
  let quote = ''
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = ''
      else word = (word ?? '') + ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      word ??= ''
    } else if (/\s/.test(ch)) {
      if (word !== null) outList.push(word)
      word = null
    } else word = (word ?? '') + ch
  }
  if (word !== null) outList.push(word)
  return outList
}

export function openWithCommand(command, file, dir, line = 1) {
  const argv = words(command)
  if (!argv.length) return null
  const filled = argv.map(w => w.replace(/\{(path|dir|line)\}/g, (_, key) => (key === 'path' ? file : key === 'dir' ? dir : String(line))))
  return argv.some(w => w.includes('{path}')) ? filled : [...filled, file]
}

function launch(argv, env) {
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: false, env: { ...process.env, ...env }, shell: process.platform === 'win32' && !/powershell/i.test(argv[0]) })
  child.on('error', () => {})
  child.unref()
}

function defaultOpen(file) {
  if (process.platform === 'win32') launch(['powershell', '-NoProfile', '-NonInteractive', '-Command', WIN_OPEN], { PANE_OPEN_TARGET: file.replace(/\//g, '\\') })
  else if (process.platform === 'darwin') launch(['open', '--', file])
  else launch(['xdg-open', file])
}

/** What Enter did on a file: the `open` option. */
export function openFile(conversationId, arg, cwd) {
  const cfg = config()
  const file = resolvePath(cwd, arg)
  if (!fs.existsSync(file)) return `no such file: ${file}`
  const setting = cfg.open.trim()
  const native = process.platform === 'win32' ? file.replace(/\//g, '\\') : file
  if (setting === '') {
    defaultOpen(native)
    return `opened ${file} with the default app`
  }
  if (setting === 'preview') {
    const text = fs.readFileSync(file, 'utf8')
    return text.split('\n').slice(0, 200).map((l, i) => `${String(i + 1).padStart(4)}  ${l}`).join('\n')
  }
  if (setting === 'editor') return editFile(conversationId, arg, cwd)
  const argv = openWithCommand(setting, native, path.dirname(native))
  if (!argv) return 'the open option is empty'
  launch(argv)
  return `opened ${file} with ${argv[0]}`
}

/** What e did in the preview: the `edit` option, else $VISUAL/$EDITOR. */
export function editFile(conversationId, arg, cwd, line = 1) {
  const cfg = config()
  const file = resolvePath(cwd, arg)
  const native = process.platform === 'win32' ? file.replace(/\//g, '\\') : file
  const command = cfg.edit || process.env.VISUAL || process.env.EDITOR || ''
  if (!command) {
    defaultOpen(native)
    return `no edit command or $VISUAL/$EDITOR set; opened ${file} with the default app`
  }
  const argv = openWithCommand(command, native, path.dirname(native), line)
  launch(argv)
  return `editing ${file} with ${argv[0]}`
}

/** y copies the path relative to the root, Y the absolute one. */
export function copyPath(conversationId, arg, cwd, absolute) {
  const t = treeOf(readConv(conversationId))
  const root = t.root || posix(cwd)
  const file = resolvePath(cwd, arg)
  const text = absolute || !file.startsWith(root + '/') ? (process.platform === 'win32' ? file.replace(/\//g, '\\') : file) : file.slice(root.length + 1)
  const r = process.platform === 'win32'
    ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value $env:GT_CLIP'], { env: { ...process.env, GT_CLIP: text }, windowsHide: true })
    : process.platform === 'darwin'
      ? spawnSync('pbcopy', { input: text })
      : spawnSync('sh', ['-c', 'command -v wl-copy >/dev/null && exec wl-copy || exec xclip -selection clipboard'], { input: text })
  return r.status === 0 ? `copied ${text}` : `could not copy ${text}`
}

export function select(conversationId, arg, cwd) {
  if (!arg) {
    updateConv(conversationId, s => { treeOf(s).selected = '' })
    return 'selection cleared'
  }
  const file = resolvePath(cwd, arg)
  if (!fs.existsSync(file)) return `no such file: ${file}`
  updateConv(conversationId, s => { treeOf(s).selected = file })
  return `selected ${file}`
}

export function toggle(conversationId, what) {
  let text = ''
  updateConv(conversationId, s => {
    const t = treeOf(s)
    if (what === 'hidden') {
      t.showHidden = !t.showHidden
      text = t.showHidden ? 'hidden files shown' : 'hidden files hidden'
    } else {
      t.showSize = !(t.showSize ?? config().column === 'size')
      text = t.showSize ? 'right column: size' : `right column: ${config().column === 'age' ? 'age' : 'date'}`
    }
  })
  return text
}
