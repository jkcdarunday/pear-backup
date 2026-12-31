'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const { exists } = require('./files')
const { platformDir, signingDir } = require('./constants')
const { ERR_INVALID_INPUT, ERR_NOT_FOUND } = require('./errors')

// Where to work. With only another platform directory, signing is null: the signing keys in the
// home directory belong to another installation, so leave them alone.
module.exports = function dirs({ platform, signing }) {
  const result = {
    platform: resolve(platform) || platformDir(),
    signing: resolve(signing) || (platform === undefined ? signingDir() : null)
  }

  // such as to a disk that is not mounted
  for (const dir of [result.platform, result.signing]) {
    if (dir !== null && exists(dir) && !fs.existsSync(dir)) {
      throw ERR_NOT_FOUND(`${dir} is a broken link`)
    }
  }

  return result
}

function resolve(dir) {
  if (dir === undefined) return null

  // such as from an unset shell variable, would mean the working directory
  if (dir === '') throw ERR_INVALID_INPUT('Directory must not be empty')

  dir = path.resolve(dir)

  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
    throw ERR_INVALID_INPUT(`${dir} is not a directory`)
  }

  return dir
}
