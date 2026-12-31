'use strict'
const os = require('bare-os')
const fs = require('bare-fs')
const path = require('bare-path')
const { isWindows, isLinux } = require('which-runtime')

// Entries in the platform directory that hold state. Everything else is runtime files,
// locks and logs, or something this version does not know about.
const COMPONENTS = ['corestores', 'db', 'blind-peer', 'applings', 'app-storage']
const APP_COMPONENTS = ['app-storage']
const RUNTIME = [
  'assets',
  'bin',
  'by-dkey',
  'current',
  'gc',
  'interfaces',
  'lock',
  'pear',
  'pear.exe',
  'pear.lock',
  'pear.log',
  'pear.sock',
  'pear-runtime'
]

module.exports = {
  COMPONENTS,
  APP_COMPONENTS,
  RUNTIME,
  MANIFEST: 'manifest.json',
  KEYS: 'keys.json',
  SUMS: 'SHA256SUMS',
  FORMAT: 1,
  STDIO: '-',
  platformDir,
  signingDir
}

// mirrors platformDir() in pear's constants.js
function platformDir(home = os.homedir()) {
  if (isWindows) {
    const appData = path.join(home, 'AppData')
    const roaming = path.join(appData, 'Roaming', 'pear')

    try {
      if (fs.statSync(roaming).isDirectory()) return roaming
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
    }

    return path.join(os.getEnv('LOCALAPPDATA') || path.join(appData, 'Local'), 'pear')
  }

  if (isLinux) return path.join(home, '.config', 'pear')

  return path.join(home, 'Library', 'Application Support', 'pear')
}

// mirrors SIGN in pear's cmd/multisig.js
function signingDir(home = os.homedir()) {
  return path.join(home, '.pear')
}
