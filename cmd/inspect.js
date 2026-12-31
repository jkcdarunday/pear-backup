'use strict'
const { command, flag, arg, summary } = require('paparam')
const run = require('./run')
const { ansi, byteSize, shorten } = require('../lib/terminal')
const { fromFlags } = require('../lib/encryption')
const { inspect } = require('..')

function op({ args, flags }) {
  return inspect({ file: args.file, encryption: fromFlags(flags) })
}

function format(data) {
  const { file, size, createdAt, platform, arch, mode } = data
  const lines = [
    `${ansi.tick} ${ansi.bold(file === '-' ? 'Backup' : file)} is intact`,
    `  Created    ${createdAt} on ${platform}-${arch}`,
    `  Contents   ${mode === 'keys' ? 'keys only' : 'full'}${size === null ? '' : `, ${byteSize(size)}`}`
  ]

  for (const { component, files, bytes } of data.components) {
    lines.push(`  ${component} ${ansi.gray(`${files} files, ${byteSize(bytes)}`)}`)
  }

  if (data.signingKeys.length > 0) lines.push('', 'Signing key files')
  for (const name of data.signingKeys) lines.push(`  ${name}`)

  if (data.links.length > 0) lines.push('', 'Writable links')
  const list = data.links.map(
    ({ link, length, store }) => `  ${ansi.green(link)} ${ansi.gray(`length ${length}, ${store}`)}`
  )
  lines.push(...shorten(list))

  return lines.join('\n')
}

module.exports = command(
  'inspect',
  summary('Verify a backup and show what is in it'),
  arg('<file>', 'Backup to inspect, or - for stdin'),
  flag('--age', 'Decrypt with age, which must be installed'),
  flag('--gpg', 'Decrypt with gpg, which must be installed'),
  flag('--json', 'JSON output'),
  run(op, format)
)
