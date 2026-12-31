'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const { isWindows } = require('which-runtime')
const { ERR_INVALID_INPUT } = require('./errors')

const DEVICE_FILE_MAX = 4096

// Yields everything below dir, parents before children, without following symlinks.
// Paths in name are relative and use forward slashes.
function* walk(dir, prefix = '') {
  const names = fs.readdirSync(dir).sort()
  for (const base of names) {
    const file = path.join(dir, base)
    const name = prefix ? prefix + '/' + base : base
    const stat = fs.lstatSync(file)
    const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'
    yield { name, base, dir, file, stat, type }
    if (type === 'directory') yield* walk(file, name)
  }
}

function exists(file) {
  try {
    fs.lstatSync(file)
    return true
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false

    throw err
  }
}

function isRocks(dir) {
  return exists(path.join(dir, 'CURRENT'))
}

// CORESTORE, or any other file written by the device-file module. These pin a store to one inode.
function isDeviceFile(file, stat) {
  if (stat.size > DEVICE_FILE_MAX) return false

  const content = b4a.toString(fs.readFileSync(file))
  return /^device\/(platform|inode|created)=/m.test(content)
}

// files that must not be, or need not be, in a backup
function isExcluded(entry) {
  if (entry.type !== 'file') return false
  if (isDeviceFile(entry.file, entry.stat)) return true
  if (entry.base === 'LOCK' || /^LOG(\.old\.\d+)?$/.test(entry.base)) return isRocks(entry.dir)

  return false
}

// true when there is nothing but empty directories
function isEmpty(target) {
  if (!exists(target)) return true
  if (!fs.lstatSync(target).isDirectory()) return false

  for (const entry of walk(target)) {
    if (entry.type !== 'directory') return false
  }

  return true
}

// Copies a directory that may hold stores. Device files are left out, and returned. RocksDB never
// changes its data files, so these are linked, which takes neither time nor space.
function copyTree(from, to) {
  const deviceFiles = []
  fs.mkdirSync(to, { recursive: true, mode: 0o700 })

  for (const entry of walk(from)) {
    const target = path.join(to, ...entry.name.split('/'))

    if (entry.type === 'directory') {
      fs.mkdirSync(target, { mode: (entry.stat.mode & 0o777) | 0o700 })
    } else if (entry.stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(entry.file), target)
    } else if (entry.type === 'other') {
      throw ERR_INVALID_INPUT(`${entry.file} cannot be copied, it is not a regular file`)
    } else if (isExcluded(entry)) {
      if (isDeviceFile(entry.file, entry.stat)) deviceFiles.push(target)
    } else if (/\.(sst|blob)$/.test(entry.base) && isRocks(entry.dir)) {
      fs.linkSync(entry.file, target)
    } else {
      fs.copyFileSync(entry.file, target)
      fs.utimesSync(target, entry.stat.mtime, entry.stat.mtime)
    }
  }

  return deviceFiles
}

function read(fd, buffer) {
  return new Promise((resolve, reject) => {
    fs.read(fd, buffer, 0, buffer.byteLength, null, (err, n) => (err ? reject(err) : resolve(n)))
  })
}

async function writeAll(fd, data) {
  let offset = 0
  while (offset < data.byteLength) {
    offset += await new Promise((resolve, reject) => {
      fs.write(fd, data, offset, data.byteLength - offset, null, (err, n) =>
        err ? reject(err) : resolve(n)
      )
    })
  }
}

// Makes a file, or the names in a directory, survive a power cut. Not every file system can do the
// latter, so that is only an attempt.
function sync(file) {
  const isDirectory = fs.statSync(file).isDirectory()

  try {
    const fd = fs.openSync(file, isWindows ? 'r+' : 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (err) {
    if (!isDirectory) throw err
  }
}

module.exports = {
  read,
  writeAll,
  walk,
  exists,
  isRocks,
  isDeviceFile,
  isExcluded,
  isEmpty,
  copyTree,
  sync
}
