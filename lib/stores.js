'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const os = require('bare-os')
const b4a = require('b4a')
const c = require('compact-encoding')
const Corestore = require('corestore')
const CorestoreStorage = require('hypercore-storage')
const RocksDB = require('rocksdb-native')
const Hyperdrive = require('hyperdrive')
const hypercoreid = require('hypercore-id-encoding')
const crypto = require('hypercore-crypto')
const messages = require('hypercore/lib/messages')
const cleanup = require('./cleanup')
const { APP_COMPONENTS } = require('./constants')
const { exists, isEmpty, isRocks, walk } = require('./files')
const { ERR_KEY_EXPORT, ERR_KEY_IMPORT } = require('./errors')

// nested: a corestore directory, with RocksDB in db/
// root: RocksDB directly in the directory, shared with other data, as blind-peer does
const NESTED = 'nested'
const ROOT = 'root'

// the options pear's sidecar uses
const OPTIONS = { manifestVersion: 1 }

// Lists the corestores below the given components, as { path, layout, component }
function findStores(platformDir, components) {
  const stores = []
  for (const component of components) {
    const dir = path.join(platformDir, component)
    if (!exists(dir) || !fs.statSync(dir).isDirectory()) continue

    if (component === 'blind-peer') {
      if (isRocks(dir)) stores.push({ path: component, layout: ROOT, component })
      continue
    }

    for (const entry of walk(dir)) {
      if (!isRocks(path.join(entry.file, 'db'))) continue

      stores.push({ path: component + '/' + entry.name, layout: NESTED, component })
    }
  }

  return stores
}

// Reads the seed and every writable core's keys. The store itself is never opened: RocksDB runs
// read-only on a temporary directory that links to the immutable data files and copies the rest.
async function exportKeys(dir, layout) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-backup-'))
  const remove = () => fs.rmSync(tmp, { recursive: true, force: true })
  const settled = cleanup.add(remove)
  let store = null

  try {
    const source = layout === ROOT ? dir : path.join(dir, 'db')

    for (const base of fs.readdirSync(source)) {
      const from = path.join(source, base)
      if (base === 'LOCK' || !fs.statSync(from).isFile()) continue

      if (/\.(sst|blob)$/.test(base)) fs.symlinkSync(from, path.join(tmp, base))
      else fs.copyFileSync(from, path.join(tmp, base))
    }

    const rocks = new RocksDB(tmp, { readOnly: true })
    const storage = new CorestoreStorage(rocks)
    const seed = await storage.getSeed()

    if (seed === null) {
      await rocks.close().catch(() => {})
      throw new Error('store has no seed')
    }

    store = new Corestore(storage, OPTIONS)

    const cores = []
    const content = new Set()

    for await (const discoveryKey of store.list()) {
      const { auth, head } = await storage.getInfo(discoveryKey)
      if (!auth.keyPair || !auth.keyPair.secretKey) continue

      const contentKey = auth.manifest ? Hyperdrive.getContentKey(auth.manifest, auth.key) : null
      if (contentKey) content.add(b4a.toString(contentKey, 'hex'))

      cores.push({
        key: b4a.toString(auth.key, 'hex'),
        publicKey: b4a.toString(auth.keyPair.publicKey, 'hex'),
        secretKey: b4a.toString(auth.keyPair.secretKey, 'hex'),
        manifest: auth.manifest
          ? b4a.toString(c.encode(messages.manifest, auth.manifest), 'hex')
          : null,
        length: head ? head.length : 0,
        fork: head ? head.fork : 0
      })
    }

    // a drive's content core follows from its metadata core, so only the latter is a link
    for (const core of cores) core.content = content.has(core.key)

    return { seed: b4a.toString(seed, 'hex'), cores }
  } catch (err) {
    throw ERR_KEY_EXPORT(`Unable to read keys from ${dir}: ${err.message}`)
  } finally {
    if (store !== null) await store.close().catch(() => {})
    remove()
    settled()
  }
}

// Creates a store from exported keys, or adds the keys to the one that is there.
// An existing store keeps its own seed. Returns the cores that were not writable before.
async function importKeys(dir, record) {
  const present = exists(record.layout === ROOT ? path.join(dir, 'CURRENT') : path.join(dir, 'db'))
  const opts = { ...OPTIONS }

  if (!present) {
    // such as a store from before RocksDB, which opening would convert
    if (!isEmpty(dir)) {
      throw ERR_KEY_IMPORT(`${dir} has data, but is not a store we can add keys to`)
    }

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    opts.primaryKey = b4a.from(record.seed, 'hex')
    opts.unsafe = true
  }

  const open = async (opts) => {
    const storage =
      record.layout === ROOT ? new CorestoreStorage(new RocksDB(dir), { id: null }) : dir
    const store = new Corestore(storage, opts)

    try {
      await store.ready()
    } catch (err) {
      await store.close().catch(() => {})
      throw err
    }

    return store
  }

  const added = []
  const store = await open(opts).catch((err) => {
    // such as an app that keeps other data in the same database
    throw ERR_KEY_IMPORT(
      `Unable to add keys to ${record.path}, nothing was changed: ${err.message}`
    )
  })

  try {
    for (const entry of record.cores) {
      const key = b4a.from(entry.key, 'hex')
      const keyPair = {
        publicKey: b4a.from(entry.publicKey, 'hex'),
        secretKey: b4a.from(entry.secretKey, 'hex')
      }

      const manifest = entry.manifest
        ? c.decode(messages.manifest, b4a.from(entry.manifest, 'hex'))
        : null
      const discoveryKey = crypto.discoveryKey(key)
      const info = await store.storage.getInfo(discoveryKey)
      if (hasSecretKey(info)) continue

      if (info && info.auth) {
        // Already there as a read-only copy. Opening it with a key pair makes only that session
        // writable, so the key pair has to be stored with the core. Its data is left alone.
        const core = await store.storage.resumeCore(discoveryKey)
        const tx = core.write()
        tx.setAuth({ ...info.auth, manifest: info.auth.manifest || manifest, keyPair })
        await tx.flush()
      } else {
        const core = store.get({ key, keyPair, manifest: manifest || undefined })
        await core.ready()
      }

      added.push(entry)
    }
  } finally {
    await store.close()
  }

  // only what is still there after opening it again counts as restored
  const reopened = await open(OPTIONS)

  try {
    for (const entry of record.cores) {
      const key = b4a.from(entry.key, 'hex')
      const info = await reopened.storage.getInfo(crypto.discoveryKey(key))

      if (!hasSecretKey(info)) {
        throw ERR_KEY_IMPORT(`Unable to restore the key of ${toLink(entry.key)}`)
      }
    }
  } finally {
    await reopened.close()
  }

  return { created: !present, added }
}

function hasSecretKey(info) {
  return !!(info && info.auth && info.auth.keyPair && info.auth.keyPair.secretKey)
}

function toLink(key) {
  return 'pear://' + hypercoreid.normalize(b4a.from(key, 'hex'))
}

// the links a user can write to, without the content cores behind them. Those of apps come last:
// there can be thousands, and they are rarely links a user knows
function links(stores) {
  const isApp = ({ path }) => APP_COMPONENTS.includes(path.split('/')[0])
  const sorted = [...stores.filter((store) => !isApp(store)), ...stores.filter(isApp)]

  const result = []
  for (const store of sorted) {
    for (const core of store.cores) {
      if (core.content) continue

      result.push({ link: toLink(core.key), length: core.length, store: store.path })
    }
  }

  return result
}

module.exports = { findStores, exportKeys, importKeys, links, toLink }
