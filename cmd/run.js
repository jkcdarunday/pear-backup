'use strict'
const { ansi } = require('../lib/terminal')

// Runs a command, then prints what format makes of its result, or JSON.
// With writes set, - means that the backup itself goes to stdout, so print to stderr.
module.exports =
  (fn, format, { writes = false } = {}) =>
  async (cmd) => {
    const print = writes && cmd.args.file === '-' ? console.error : console.log
    const { json } = cmd.flags

    try {
      const result = await fn(cmd)
      print(json ? JSON.stringify(result) : format(result))
    } catch (err) {
      const { code, message } = err
      if (json) print(JSON.stringify({ error: { code, message } }))
      else console.error(`${ansi.cross} ${String(code).startsWith('ERR_') ? message : err.stack}`)

      Bare.exitCode = 1
    }
  }
