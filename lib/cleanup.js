'use strict'
const os = require('bare-os')
const Signal = require('bare-signals')

// Synchronous undo functions for temporary files, run if the process is interrupted
const pending = new Set()
let signals = []

exports.add = function add(fn) {
  pending.add(fn)
  return () => pending.delete(fn)
}

exports.run = function run() {
  for (const fn of [...pending].reverse()) {
    try {
      fn()
    } catch {}
  }

  pending.clear()
}

exports.handle = function handle() {
  signals = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((name) => {
    const signal = new Signal(name)
    signal.on('signal', () => {
      exports.run()

      // End by the signal itself. Bare.exit waits for reads and writes in progress, and those on
      // a pipe can take forever
      signal.stop()
      os.kill(os.pid(), name)
    })

    signal.start()
    signal.unref()

    return signal
  })
}
