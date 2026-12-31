'use strict'
const { command, flag, arg, summary, description } = require('paparam')
const run = require('./run')
const { ansi, shorten } = require('../lib/terminal')
const { fromFlags } = require('../lib/encryption')
const { restore } = require('..')

function op({ args, flags }) {
  return restore({
    file: args.file,
    encryption: fromFlags(flags),
    keysOnly: flags.keysOnly,
    merge: flags.merge,
    force: flags.force,
    dryRun: flags.dryRun,
    platform: flags.platformDir,
    signing: flags.signingDir
  })
}

function format(result) {
  const { mode, platform, dryRun, createdAt, createdOn, replaced, merged, backup, links } = result
  const { added, kept, skipped, replaced: replacedKeys } = result.signingKeys
  const lines = []

  if (result.resumed) {
    lines.push(
      `${ansi.warning} Finished an earlier restore that was interrupted, and did nothing else`
    )
  }

  if (createdOn !== Bare.platform) {
    lines.push(`${ansi.warning} This backup is from ${createdOn}. Restoring it here is untested`)
  }

  for (const name of kept) {
    lines.push(`${ansi.warning} Kept the existing signing key ${name}, the backup has another`)
  }

  if (skipped.length > 0) {
    lines.push(
      `${ansi.warning} Skipped signing keys ${skipped.join(', ')}: add --signing-dir to restore them`
    )
  }

  const what = `${mode === 'keys' ? 'keys' : 'backup'} of ${createdAt} to ${platform}`
  if (dryRun) {
    const moved = [...replaced, ...replacedKeys]
    lines.push(`Would restore ${what}`)
    if (moved.length > 0) lines.push(`Would move aside: ${moved.join(', ')}`)
    lines.push('Backup is intact. Dry run, nothing changed')

    return lines.join('\n')
  }

  lines.push(`${ansi.tick} Restored ${what}`)

  for (const { store, created, added, total } of merged) {
    lines.push(`  ${store} ${ansi.gray(created ? 'created' : `${added} of ${total} keys added`)}`)
  }

  if (added.length > 0) lines.push(`  Signing key files added: ${added.join(', ')}`)
  if (backup) lines.push(`  Previous data moved to ${backup}`)

  if (links.length > 0) {
    lines.push(
      '',
      `${ansi.warning} ${ansi.bold('Before you stage, or otherwise write, to any of these links')}`,
      '  sync the latest version from a peer. Writing first can break the link for everyone.',
      '  Do not use the original installation and this one at the same time.',
      '',
      ...shorten(
        links.map(({ link, length }) => `  ${ansi.green(link)} ${ansi.gray(`length ${length}`)}`)
      )
    )
  }

  return lines.join('\n')
}

module.exports = command(
  'restore',
  summary('Restore a backup'),
  description`
    Restore a backup, after checking all of it.

    Stops if there is existing data, unless --force or --merge is set.
    Either way the old data is moved aside, not deleted.
    Pear must not be running.
  `,
  arg('<file>', 'Backup to restore, or - for stdin'),
  flag('--keys-only', 'Restore only private keys, also from a full backup'),
  flag(
    '--merge',
    'With keys only: add link keys to the existing stores, which keep their identity'
  ),
  flag('--force', 'Move existing data aside and replace it. Nothing is deleted'),
  flag('--age', 'Decrypt with age, which must be installed'),
  flag('--gpg', 'Decrypt with gpg, which must be installed'),
  flag('--platform-dir <path>', 'Pear directory to use. Leaves signing keys out by default'),
  flag('--signing-dir <path>', 'Signing key directory to use'),
  flag('--dry-run|-d', 'Check the backup and show what would be restored'),
  flag('--json', 'JSON output'),
  run(op, format)
)
