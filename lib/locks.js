'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const fsx = require('fs-native-extensions')
const { walk, exists, isRocks, isDeviceFile } = require('./files')
const { ERR_LOCKED } = require('./errors')

// Takes the same locks as Pear and its stores, so nothing can open them. Returns a function that
// releases them. Lock files are opened without writing: changing a device file makes its store
// unopenable.
module.exports = function lock(platform, components) {
  const fds = []
  const release = () => {
    for (const fd of fds.splice(0)) fs.closeSync(fd)
  }

  const take = (file, flags) => {
    const fd = fs.openSync(file, flags)
    fds.push(fd)
    if (fsx.tryLock(fd)) return

    throw ERR_LOCKED(
      `${file} is in use. Close all Pear apps, run "pear sidecar shutdown", and try again`
    )
  }

  try {
    take(path.join(platform, 'pear.lock'), 'a+')

    for (const component of components) {
      const dir = path.join(platform, component)
      if (!exists(dir) || !fs.statSync(dir).isDirectory()) continue

      const root = path.join(dir, 'LOCK')
      if (isRocks(dir) && exists(root)) take(root, 'r+')

      for (const entry of walk(dir)) {
        if (entry.type !== 'file' || entry.file === root) continue

        const lockable =
          (entry.base === 'LOCK' && isRocks(entry.dir)) || isDeviceFile(entry.file, entry.stat)
        if (lockable) take(entry.file, 'r+')
      }
    }
  } catch (err) {
    release()
    throw err
  }

  return release
}
