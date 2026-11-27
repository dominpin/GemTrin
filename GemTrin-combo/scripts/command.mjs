// The slash command of the plugin. In agy it is a skill (skills/<name>/SKILL.md) that runs
//
//   node <plugin>/scripts/command.mjs <command> [args...]
//
// and shows what it prints. Commands:
//   cache-tax [status | guard warn | guard refuse]

import { pathToFileURL } from 'node:url'
import { mainConversation } from './common.mjs'
import * as cache from './cachetax.mjs'

export function run(argv, { conversationId } = {}) {
  const [command, ...rest] = argv
  const id = conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || mainConversation()
  const args = rest.join(' ').trim()
  switch (command) {
    case 'cache-tax':
      return cache.cacheTax(id, args)
    default:
      return 'commands: cache-tax'
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(run(process.argv.slice(2)) + '\n')
}
