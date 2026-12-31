'use strict'
const env = require('bare-env')
const { spawn, spawnSync } = require('bare-subprocess')
const { ERR_INVALID_INPUT, ERR_NOT_FOUND, ERR_ENCRYPTION } = require('./errors')

// Tools that encrypt stdin to stdout, and decrypt a file to stdout. They ask for the passphrase
// on the terminal themselves.
const TOOLS = {
  age: { encrypt: ['-p'], decrypt: ['-d'] },
  gpg: { encrypt: ['-c'], decrypt: ['-d'] }
}

exports.fromFlags = function fromFlags({ age, gpg }) {
  if (age && gpg) throw ERR_INVALID_INPUT('Use either --age or --gpg, not both')

  return age ? 'age' : gpg ? 'gpg' : null
}

exports.check = function check(tool) {
  if (tool === null) return
  if (!Object.hasOwn(TOOLS, tool)) throw ERR_INVALID_INPUT(`Unknown encryption tool ${tool}`)

  const { status } = spawnSync(tool, ['--version'], { stdio: 'ignore' })
  if (status !== 0) {
    throw ERR_NOT_FOUND(`${tool} is not installed, or not in PATH`)
  }
}

// Returns the process, which writes to fd what is written to its stdin
exports.encrypt = function encrypt(tool, fd) {
  return start(tool, TOOLS[tool].encrypt, ['pipe', fd, 'inherit'])
}

// Returns the process, with the contents on its stdout. Without a file it reads our stdin.
// Do not trust the contents before it has exited with 0
exports.decrypt = function decrypt(tool, file = null) {
  const args = file === null ? [] : [file]
  return start(tool, [...TOOLS[tool].decrypt, ...args], ['inherit', 'pipe', 'inherit'])
}

function start(tool, args, stdio) {
  const child = spawn(tool, args, { stdio, env: { ...env, ...terminal(tool) } })
  child.exited = new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(ERR_ENCRYPTION(`${tool} failed`))
    })
  })

  child.exited.catch(() => {})
  return child
}

// gpg looks for the terminal on stdin, which can be a pipe. Look at ours, and then at stderr
function terminal(tool) {
  if (tool !== 'gpg' || env.GPG_TTY) return {}

  for (const fd of [0, 2]) {
    const { status, stdout } = spawnSync('tty', [], {
      stdio: [fd, 'pipe', 'ignore']
    })

    if (status === 0) return { GPG_TTY: stdout.toString().trim() }
  }

  return {}
}
