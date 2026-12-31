'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const tar = require('tar-stream')
const b4a = require('b4a')
const c = require('compact-encoding')
const sodium = require('sodium-native')
const tty = require('bare-tty')
const { Readable, Writable, pipelinePromise } = require('streamx')
const { isWindows } = require('which-runtime')
const messages = require('hypercore/lib/messages')
const crypto = require('hypercore-crypto')
const cleanup = require('./cleanup')
const { encrypt, decrypt } = require('./encryption')
const { read, writeAll, sync } = require('./files')
const { COMPONENTS, MANIFEST, KEYS, SUMS, FORMAT, STDIO } = require('./constants')
const {
  ERR_INVALID_BACKUP,
  ERR_INVALID_INPUT,
  ERR_CHANGED,
  ERR_EXISTS,
  ERR_NOT_FOUND
} = require('./errors')

const BUFFER = 256 * 1024
const MAX_META = 64 * 1024 * 1024

/* A backup is a plain tar: manifest.json, keys.json, signing/<name>, platform/<component>/...
  and last SHA256SUMS, as sha256sum writes it. A tar has no checksums for contents, and one cut
  off between two entries looks complete, so a backup is only valid if SHA256SUMS is there. */

class Sums {
  constructor() {
    this.text = ''
    this.state = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  }

  start() {
    sodium.crypto_hash_sha256_init(this.state)
  }

  update(data) {
    sodium.crypto_hash_sha256_update(this.state, data)
  }

  end(name) {
    const hash = b4a.alloc(sodium.crypto_hash_sha256_BYTES)
    sodium.crypto_hash_sha256_final(this.state, hash)
    this.text += `${b4a.toString(hash, 'hex')}  ${name}\n`
  }

  // passes contents through, adding them up on the way
  async *read(name, contents) {
    this.start()

    for await (const chunk of contents) {
      this.update(chunk)
      yield chunk
    }

    this.end(name)
  }
}

class ArchiveWriter {
  constructor(file, encryption = null) {
    this.stdout = file === STDIO
    this.file = file
    this.partial = file + '.partial'

    if (this.stdout) {
      if (tty.isTTY(1)) throw ERR_INVALID_INPUT('Refusing to write a backup to the terminal')

      this.fd = 1
      this.settled = () => {}
    } else {
      if (fs.existsSync(file)) throw ERR_EXISTS(`${file} already exists`)

      if (fs.existsSync(this.partial)) {
        throw ERR_EXISTS(
          `${this.partial} already exists. If it is from a backup that was cut short, delete it`
        )
      }

      // wx: also refuses to follow or reuse something that is already there
      this.fd = fs.openSync(this.partial, 'wx', 0o600)
      this.settled = cleanup.add(() => fs.rmSync(this.partial))
    }

    this.sums = new Sums()
    this.pack = tar.pack()
    this.done =
      encryption === null
        ? pipelinePromise(this.pack, new FileSink(this.fd))
        : through(
            () => encrypt(encryption, this.fd),
            (child) => pipelinePromise(this.pack, child.stdin)
          )
    this.done.catch(() => {})
  }

  async json(name, value) {
    const data = b4a.from(JSON.stringify(value))
    this.sums.start()
    this.sums.update(data)
    this.sums.end(name)
    await this._entry({ name, mode: 0o600 }, data)
  }

  directory(name, stat) {
    return this._entry({ name, type: 'directory', mode: stat.mode & 0o777, mtime: stat.mtime })
  }

  _entry(header, buffer = b4a.alloc(0)) {
    return Promise.race([
      new Promise((resolve, reject) => {
        this.pack.entry(header, buffer, (err) => (err ? reject(err) : resolve()))
      }),
      this.done
    ])
  }

  async copy(name, file, stat) {
    const fd = fs.openSync(file, 'r')
    try {
      const closed = Promise.withResolvers()
      const entry = this.pack.entry(
        { name, size: stat.size, mode: stat.mode & 0o777, mtime: stat.mtime },
        (err) => (err ? closed.reject(err) : closed.resolve())
      )

      closed.promise.catch(() => {})
      entry.on('error', () => {}) // reported through closed and done

      let left = stat.size
      this.sums.start()

      while (left > 0) {
        const buffer = b4a.allocUnsafe(Math.min(BUFFER, left))
        const n = await read(fd, buffer)
        if (n === 0) break

        left -= n
        this.sums.update(buffer.subarray(0, n))
        if (entry.write(buffer.subarray(0, n)) === false) await Writable.drained(entry)
        if (entry.destroying) break
      }

      if (entry.destroying) await Promise.race([closed.promise, this.done])

      const now = fs.fstatSync(fd)
      if (left > 0 || now.size !== stat.size || now.mtime.getTime() !== stat.mtime.getTime()) {
        throw ERR_CHANGED(`${file} changed while it was being backed up`)
      }

      this.sums.end(name)
      entry.end()
      await Promise.race([closed.promise, this.done])
    } finally {
      fs.closeSync(fd)
    }
  }

  // Returns the size, or null for stdout
  async finish() {
    await this._entry({ name: SUMS, mode: 0o600 }, b4a.from(this.sums.text))
    this.pack.finalize()
    await this.done
    if (this.stdout) return null

    fs.fsyncSync(this.fd)
    fs.closeSync(this.fd)
    this.fd = -1
    if (fs.existsSync(this.file)) throw ERR_EXISTS(`${this.file} already exists`)

    fs.renameSync(this.partial, this.file)
    this.settled()
    sync(path.dirname(this.file))

    return fs.statSync(this.file).size
  }

  // Returns the error to report: when the encryption tool failed, that is why the rest did
  async abort(err) {
    this.pack.destroy()
    const cause = await this.done.catch((err) => err)

    if (!this.stdout) {
      if (this.fd !== -1) fs.closeSync(this.fd)
      this.fd = -1
      fs.rmSync(this.partial, { force: true })
      this.settled()
    }

    return cause?.code === 'ERR_ENCRYPTION' ? cause : err
  }
}

// fs.createReadStream stops at the size of the file, which is 0 for a pipe
class Stdin extends Readable {
  _read(cb) {
    const buffer = b4a.allocUnsafe(BUFFER)
    read(0, buffer).then((n) => {
      this.push(n > 0 ? buffer.subarray(0, n) : null)
      cb(null)
    }, cb)
  }
}

class FileSink extends Writable {
  constructor(fd) {
    super()
    this.fd = fd
  }

  _write(data, cb) {
    writeAll(this.fd, data).then(() => cb(null), cb)
  }
}

// Reads a whole backup and verifies it. Nothing read may be trusted, or put in its final place,
// before this resolves. Calls onmanifest, then onkeys, then onentry for every file and directory.
async function readArchive(file, { encryption = null, onmanifest, onkeys, onentry } = {}) {
  const stdin = file === STDIO
  if (stdin && tty.isTTY(0)) throw ERR_INVALID_INPUT('Pipe a backup in to read it from stdin')
  if (!stdin && !fs.existsSync(file)) throw ERR_NOT_FOUND(`${file} does not exist`)

  const extract = tar.extract()
  const done =
    encryption === null
      ? pipelinePromise(stdin ? new Stdin() : fs.createReadStream(file), extract)
      : through(
          () => decrypt(encryption, stdin ? null : file),
          (child) => pipelinePromise(child.stdout, extract)
        )
  done.catch(() => {})
  const seen = new Set()
  const sums = new Sums()
  let manifest = null
  let keys = null
  let complete = false

  try {
    for await (const entry of extract) {
      const { type } = entry.header
      const name = entry.header.name.replace(/\/$/, '')
      if (complete || seen.has(name)) throw ERR_INVALID_BACKUP(`Unexpected entry: ${name}`)

      seen.add(name)

      if (manifest === null) {
        if (name !== MANIFEST) throw ERR_INVALID_BACKUP('Not a Pear backup, it has no manifest')

        manifest = validateManifest(await readJSON(entry, sums.read(name, entry)))
        if (onmanifest) await onmanifest(manifest)
      } else if (keys === null) {
        if (name !== KEYS) throw ERR_INVALID_BACKUP('Backup has no keys')

        keys = validateKeys(await readJSON(entry, sums.read(name, entry)))
        if (onkeys) await onkeys(keys)
      } else if (name === SUMS) {
        const expected = await readAll(entry)
        if (b4a.toString(expected) !== sums.text) {
          throw ERR_INVALID_BACKUP('Backup is corrupted, checksums do not match')
        }

        complete = true
      } else {
        validateName(name)

        if (type !== 'file' && type !== 'directory') {
          throw ERR_INVALID_BACKUP(`Unexpected entry type in backup: ${name}`)
        }

        const contents = type === 'file' ? sums.read(name, entry) : entry
        if (onentry) await onentry(name, entry.header, contents)

        // hash what was not used
        for await (const _ of contents);
      }
    }

    await done
  } catch (err) {
    if (encryption !== null) await done.catch(() => {})

    // errors from the tar parser have no code
    if (err.code) throw err

    throw ERR_INVALID_BACKUP(
      `Not a Pear backup, or it is damaged: ${err.message}. If it is encrypted, use --age or --gpg`
    )
  }

  if (!complete) throw ERR_INVALID_BACKUP('Backup is incomplete')

  return { manifest, keys }
}

// Runs a pipeline through a process. Both have to succeed
async function through(start, pipe) {
  const child = start()
  try {
    await pipe(child)
  } catch (err) {
    child.kill()
    await child.exited.catch(() => {})

    // it exited by itself, which is why the pipe broke
    if (child.exitCode) await child.exited
    throw err
  }

  await child.exited
}

async function readAll(contents) {
  const chunks = []
  for await (const chunk of contents) chunks.push(chunk)

  return b4a.concat(chunks)
}

async function readJSON({ header }, contents) {
  if (header.size > MAX_META) throw ERR_INVALID_BACKUP('Backup is corrupted')

  const data = await readAll(contents)
  try {
    return JSON.parse(b4a.toString(data))
  } catch {
    throw ERR_INVALID_BACKUP('Backup is corrupted')
  }
}

function validateManifest(manifest) {
  if (manifest?.format !== FORMAT) {
    throw ERR_INVALID_BACKUP(`Unsupported backup format ${manifest?.format}`)
  }

  if (manifest.mode !== 'full' && manifest.mode !== 'keys') {
    throw ERR_INVALID_BACKUP(`Unknown backup mode ${manifest.mode}`)
  }

  if (
    !Array.isArray(manifest.components) ||
    !manifest.components.every((component) => COMPONENTS.includes(component))
  ) {
    throw ERR_INVALID_BACKUP('Backup contains unknown components')
  }

  if (!Array.isArray(manifest.deviceFiles)) throw ERR_INVALID_BACKUP('Backup is corrupted')

  for (const name of manifest.deviceFiles) validateName('platform/' + name)

  return manifest
}

function validateKeys(keys) {
  const hex = (value, bytes) =>
    typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value)
  const seen = new Set()
  if (!Array.isArray(keys?.stores)) throw ERR_INVALID_BACKUP('Backup is corrupted')

  for (const store of keys.stores) {
    if (typeof store.path !== 'string') throw ERR_INVALID_BACKUP('Backup is corrupted')

    validateName('platform/' + store.path)
    const valid =
      (store.layout === 'nested' || store.layout === 'root') &&
      hex(store.seed, 32) &&
      Array.isArray(store.cores) &&
      store.cores.every(
        (core) =>
          hex(core?.key, 32) &&
          hex(core.publicKey, 32) &&
          hex(core.secretKey, 64) &&
          isKeyPair(core) &&
          isManifest(core.manifest)
      )
    if (!valid || seen.has(store.path)) throw ERR_INVALID_BACKUP('Backup is corrupted')

    seen.add(store.path)
  }

  return keys
}

function isKeyPair({ publicKey, secretKey }) {
  return crypto.validateKeyPair({
    publicKey: b4a.from(publicKey, 'hex'),
    secretKey: b4a.from(secretKey, 'hex')
  })
}

// the manifest of a core, or null for one from before manifests
function isManifest(value) {
  if (value === null) return true

  try {
    const data = b4a.from(value, 'hex')
    c.decode(messages.manifest, data)
    return b4a.toString(data, 'hex') === value
  } catch {
    return false
  }
}

// Only platform/<component>/... and signing/<name>, with nothing that could leave the target
function validateName(name) {
  const parts = name.split('/')
  const illegal = isWindows ? /[\\:\0]/ : /\0/

  const safe = parts.every(
    (part) => part !== '' && part !== '.' && part !== '..' && !illegal.test(part)
  )

  const known =
    (parts[0] === 'platform' && COMPONENTS.includes(parts[1])) ||
    (parts[0] === 'signing' && parts.length === 2)
  if (!safe || !known) throw ERR_INVALID_BACKUP(`Unsafe path in backup: ${name}`)
}

// Writes one entry below dir, which must be a directory only we write to
async function extractEntry(dir, name, header, contents) {
  const target = path.join(dir, ...name.split('/'))
  const { type, mode, mtime } = header

  if (type === 'directory') {
    fs.mkdirSync(target, { recursive: true, mode: (mode & 0o777) | 0o700 })
    return
  }

  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const fd = fs.openSync(target, 'wx', (mode & 0o777) | 0o600)

  try {
    for await (const chunk of contents) await writeAll(fd, chunk)
  } finally {
    fs.closeSync(fd)
  }

  fs.utimesSync(target, mtime, mtime)
}

module.exports = { ArchiveWriter, readArchive, extractEntry, readAll }
