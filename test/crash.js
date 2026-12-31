'use strict'
// Restores, and dies in the middle of swapping the data in: crash.js <which call> <options>
const fs = require('bare-fs')
const os = require('bare-os')
const swap = require('../lib/swap')

const [nth, opts] = Bare.argv.slice(2)
let left = Infinity

for (const name of ['renameSync', 'mkdirSync', 'writeFileSync', 'chmodSync', 'rmSync']) {
  const original = fs[name]
  fs[name] = (...args) => {
    if (left-- === 0) {
      if (name === 'writeFileSync') original(args[0], args[1].slice(0, args[1].length >> 1))
      os.kill(os.pid(), 'SIGKILL')
    }

    return original(...args)
  }
}

for (const name of ['swap', 'resume']) {
  const original = swap[name]
  swap[name] = (arg) => {
    left = Number(nth)
    const result = original(arg)
    left = Infinity
    return result
  }
}

require('../ops/restore')(JSON.parse(opts))
