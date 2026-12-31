'use strict'
const { command, flag, arg, summary, description } = require('paparam')
const run = require('./run')
const { ansi, byteSize } = require('../lib/terminal')
const { fromFlags } = require('../lib/encryption')
const { create } = require('..')

const REASONS = {
  apps: 'app storage, add --include-apps to back it up',
  'signing-dir': 'add --signing-dir to back them up',
  unknown: 'not recognised',
  'not-a-file': 'not a regular file',
  'unreadable-keys': 'keys could not be read, so --keys-only cannot restore them'
}

function op({ args, flags }) {
  const encryption = fromFlags(flags)
  return create({
    file: args.file || defaultName(encryption),
    encryption,
    keysOnly: flags.keysOnly,
    includeApps: flags.includeApps,
    dryRun: flags.dryRun,
    platform: flags.platformDir,
    signing: flags.signingDir
  })
}

function format(result) {
  const { file, mode, platform, dryRun, encryption, components, skipped, links, size } = result
  const lines = [`${mode === 'keys' ? 'Keys' : 'Backup'} from ${platform}`]

  for (const { component, files, bytes } of components) {
    lines.push(`  ${component} ${ansi.gray(`${files} files, ${byteSize(bytes)}`)}`)
  }

  lines.push(`  ${result.signingKeys.length} signing key files`)

  for (const { name, reason } of skipped) {
    lines.push(`${ansi.warning} Skipped ${name}: ${REASONS[reason]}`)
  }

  if (dryRun) return [...lines, 'Dry run, nothing written'].join('\n')

  lines.push(
    `${ansi.tick} ${file === '-' ? 'Written to stdout' : `${ansi.bold(file)} ${ansi.gray(byteSize(size))}`}`
  )
  lines.push(`  ${links.length} writable links`)

  if (encryption === null && file !== '-') {
    lines.push(`${ansi.warning} Not encrypted, and it contains private keys. See --age and --gpg`)
  }

  return lines.join('\n')
}

function defaultName(encryption) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  return `pear-${stamp}.tar${encryption ? '.' + encryption : ''}`
}

module.exports = command(
  'create',
  summary('Create a backup'),
  description`
    Back up Pear's stores, database and signing keys to a tar file.

    The file contains private keys. It is not encrypted without --age or --gpg.

    Pear must not be running. The Pear directory is not changed.
  `,
  arg('[file]', 'File to write, or - for stdout. Must not exist'),
  flag('--keys-only', 'Back up only private keys, not the data in the stores'),
  flag('--include-apps', 'Include app-storage, which can be large'),
  flag('--age', 'Encrypt with age, which must be installed'),
  flag('--gpg', 'Encrypt with gpg, which must be installed'),
  flag('--platform-dir <path>', 'Pear directory to use. Leaves signing keys out by default'),
  flag('--signing-dir <path>', 'Signing key directory to use'),
  flag('--dry-run|-d', 'Show what would be backed up'),
  flag('--json', 'JSON output'),
  run(op, format, { writes: true })
)
