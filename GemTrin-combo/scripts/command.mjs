// The slash commands of the four parts. In Claude Code they were registered with
// $.command.register; in agy each is a skill (skills/<name>/SKILL.md) that runs
//
//   node <plugin>/scripts/command.mjs <command> [args...]
//
// and shows what it prints. Commands:
//   keepwarm [6h | 90m [every 5m] | always | off | status]
//   cache-tax [status | guard warn | guard refuse]
//   agents-info [open | compact | done | dismiss]     (no argument toggles the panel)
//   filetree [path] | open <file> | edit <file> [line] | copy <file> [abs] | select [file] | hidden | size

import { pathToFileURL } from 'node:url'
import { mainConversation, posix, readConv } from './common.mjs'
import * as savvy from './savvy.mjs'
import * as cache from './cachetax.mjs'
import * as tree from './filetree.mjs'

export function run(argv, { conversationId, cwd = process.cwd(), cols = Number(process.env.COLUMNS) || 100 } = {}) {
  const [command, ...rest] = argv
  const id = conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || mainConversation()
  const args = rest.join(' ').trim()
  switch (command) {
    case 'keepwarm':
      return cache.keepwarm(id, args)
    case 'cache-tax':
      return cache.cacheTax(id, args)
    case 'agents-info': {
      if (rest[0] === 'dismiss') return savvy.dismiss(id)
      if (rest[0] === 'compact' || rest[0] === 'done') {
        const text = savvy.togglePanel(id, rest[0])
        return [text, ...savvy.panelLines(readConv(id), { cols })].join('\n')
      }
      const text = savvy.togglePanel(id, rest[0] === 'open' ? 'open' : 'toggle')
      return [text, ...savvy.panelLines(readConv(id), { cols, compact: false })].join('\n')
    }
    case 'filetree': {
      const [sub, ...more] = rest
      if (sub === 'open') return tree.openFile(id, more.join(' '), cwd)
      if (sub === 'edit') {
        const line = Number(more[more.length - 1])
        return Number.isInteger(line) && more.length > 1 ? tree.editFile(id, more.slice(0, -1).join(' '), cwd, line) : tree.editFile(id, more.join(' '), cwd)
      }
      if (sub === 'copy') {
        const abs = more[more.length - 1] === 'abs'
        return tree.copyPath(id, (abs ? more.slice(0, -1) : more).join(' '), cwd, abs)
      }
      if (sub === 'select') return tree.select(id, more.join(' '), cwd)
      if (sub === 'hidden' || sub === 'size') return [tree.toggle(id, sub), ...tree.render(id, { cwd: posix(cwd), cols })].join('\n')
      const root = tree.setRoot(id, args, posix(cwd))
      return tree.render(id, { root: args ? root : undefined, cwd: posix(cwd), cols }).join('\n')
    }
    default:
      return 'commands: keepwarm, cache-tax, agents-info, filetree'
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(run(process.argv.slice(2)) + '\n')
}
