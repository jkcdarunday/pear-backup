'use strict'
const { command, bail, summary, header, footer } = require('paparam')
const { version } = require('../package.json')
const create = require('./create')
const restore = require('./restore')
const inspect = require('./inspect')

module.exports = (argv) => {
  const cmd = command(
    'pear-backup',
    header(`pear-backup ${version} - unofficial, not affiliated with Holepunch`),
    summary('Back up and restore Pear'),
    bail((bail) => {
      const what = bail.flag ? `--${bail.flag.name}` : bail.arg ? bail.arg.value : ''
      console.error(bail.err ? bail.err.message : `${bail.reason} ${what}`)
      Bare.exitCode = 1
    }),
    footer('Backups contain private keys. Anyone who can read one can act as you.'),
    create,
    restore,
    inspect
  )

  return cmd.parse(argv)
}
