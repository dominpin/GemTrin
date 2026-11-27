// The one look of all four parts: one palette, one light/dark reading, one
// NO_COLOR rule, and one shape for a row in the band (agy's status line).
//
// Claude Code had a `theme` setting; agy has `colorScheme` in
// ~/.gemini/antigravity-cli/settings.json. Any scheme with "light" in its name
// gets the light palette; "terminal" and the dark schemes get the dark one.

import path from 'node:path'
import { AGY_DIR, readJson } from './common.mjs'

const DARK = {
  accent: '#D97757',
  success: '#5FBF8F',
  warning: '#E5C07B',
  danger: '#E06C75',
  info: '#61AFEF',
  muted: '#8A8F98',
}

// Darker on a light terminal so each still reads against white.
const LIGHT = {
  accent: '#B8532F',
  success: '#1E7B4F',
  warning: '#8A5A00',
  danger: '#B42318',
  info: '#1E4FA3',
  muted: '#5B6270',
}

const NONE = { accent: undefined, success: undefined, warning: undefined, danger: undefined, info: undefined, muted: undefined }

export const MARK = '●'
export const SEP = ' · '

export function isLight() {
  const s = readJson(path.join(AGY_DIR, 'settings.json'), {}) ?? {}
  return typeof s.colorScheme === 'string' && s.colorScheme.toLowerCase().includes('light')
}

export function isNoColor() {
  return Boolean(process.env.NO_COLOR)
}

export function palette() {
  if (isNoColor()) return NONE
  return isLight() ? LIGHT : DARK
}

/** The full palette whatever NO_COLOR says. */
export function solid() {
  return isLight() ? LIGHT : DARK
}

// ---- ANSI: the terminal's Text props ---------------------------------------

export function paint(text, { color, bold, dim, italic } = {}) {
  if (isNoColor()) return String(text)
  let pre = ''
  if (bold) pre += '\x1b[1m'
  if (dim) pre += '\x1b[2m'
  if (italic) pre += '\x1b[3m'
  if (color) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color)
    if (m) pre += `\x1b[38;2;${parseInt(m[1], 16)};${parseInt(m[2], 16)};${parseInt(m[3], 16)}m`
  }
  return pre ? `${pre}${text}\x1b[0m` : String(text)
}

/** Visible width of a string, ANSI codes left out. */
export function width(s) {
  return [...String(s).replace(/\x1b\[[0-9;]*m/g, '')].length
}

export function truncate(s, max) {
  const chars = [...String(s)]
  return chars.length > max ? chars.slice(0, Math.max(1, max - 1)).join('') + '…' : String(s)
}
