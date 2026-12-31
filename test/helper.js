'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const Corestore = require('corestore')
const Hyperdrive = require('hyperdrive')
const RocksDB = require('rocksdb-native')
const CorestoreStorage = require('hypercore-storage')
const b4a = require('b4a')
const { create } = require('..')
const { platformDir } = require('../lib/constants')
const { walk } = require('../lib/files')

const OPTIONS = { manifestVersion: 1, compat: false, wait: true }

// A synthetic Pear home: platform corestore with a drive and a core with its own key pair,
// a blind peer store, an app store with a file beside it, runtime files and signing keys
async function createHome(t) {
  const home = fs.realpathSync(await t.tmp())
  const platform = platformDir(home)
  const signing = path.join(home, '.pear')
  const store = path.join(platform, 'corestores', 'platform-next')
  fs.mkdirSync(store, { recursive: true })
  fs.mkdirSync(signing)
  fs.writeFileSync(path.join(signing, 'default'), 'encrypted secret')
  fs.writeFileSync(path.join(signing, 'default.public'), 'public')
  fs.writeFileSync(path.join(platform, 'pear.lock'), '')
  fs.writeFileSync(path.join(platform, 'pear.log'), 'log')
  fs.mkdirSync(path.join(platform, 'by-dkey', 'abc'), { recursive: true })
  fs.writeFileSync(path.join(platform, 'by-dkey', 'abc', 'runtime'), 'runtime')

  const info = { home, platform, signing, store }

  const corestore = await openStore(store)
  info.identity = (await corestore.createKeyPair('holepunch')).publicKey

  // the way pear touch makes a link
  const keyPair = await corestore.createKeyPair('some random name')
  const drive = new Hyperdrive(corestore.session(), (await touch(corestore, keyPair)).key)
  await drive.ready()
  await drive.put('/package.json', b4a.from('{"name":"x"}'))
  await drive.put('/big', b4a.alloc(300_000, 'big'))
  info.driveKey = drive.key
  info.length = drive.core.length
  await drive.close()
  await corestore.close()

  const db = new RocksDB(path.join(platform, 'db'))
  await db.ready()
  await db.close()

  const blind = new Corestore(
    new CorestoreStorage(new RocksDB(path.join(platform, 'blind-peer'))),
    OPTIONS_NO_WAIT
  )

  await blind.ready()
  await blind.close()

  info.app = path.join(platform, 'app-storage', 'by-dkey', 'f00d')
  const app = await openStore(info.app)
  const core = app.get({ name: 'app' })
  await core.append('app data')
  info.appKey = core.key
  await app.close()
  fs.writeFileSync(path.join(info.app, 'settings.json'), '{}')

  return info
}

const OPTIONS_NO_WAIT = { manifestVersion: 1, compat: false }

async function touch(corestore, keyPair) {
  const core = corestore.get({ keyPair, exclusive: true })
  await core.ready()
  const key = core.key
  await core.close()

  return { key }
}

async function emptyHome(t) {
  const home = fs.realpathSync(await t.tmp())
  return {
    home,
    platform: platformDir(home),
    signing: path.join(home, '.pear')
  }
}

async function openStore(dir, opts) {
  const store = new Corestore(dir, { ...OPTIONS, ...opts })
  await store.ready()

  return store
}

// what a restored platform store holds for the synthetic link
async function readLink(dir, link) {
  const store = await openStore(dir)
  try {
    const identity = (await store.createKeyPair('holepunch')).publicKey
    const drive = new Hyperdrive(store.session(), link)
    await drive.ready()
    const { length } = drive.core
    const big = length > 0 ? await drive.get('/big', { wait: false }) : null
    const result = { identity, length, writable: drive.writable, big }
    await drive.close()

    return result
  } finally {
    await store.close()
  }
}

// the result of an op, or its error
async function run(promise) {
  try {
    return { final: await promise, error: null }
  } catch (error) {
    return { final: null, error }
  }
}

// every file with its content, to show that nothing changed
function snapshot(dir) {
  const result = {}
  if (!fs.existsSync(dir)) return result

  for (const { name, type, file, stat } of walk(dir)) {
    result[name] =
      type === 'file'
        ? [stat.ino, stat.mtime.getTime(), b4a.toString(fs.readFileSync(file), 'base64')].join()
        : type
  }

  return result
}

function siblings(platform) {
  return fs.readdirSync(path.dirname(platform)).sort()
}

// names, contents and modes. Not inodes: a signing key is copied back
function contents(dir) {
  const result = {}
  for (const { name, type, file, stat } of walk(dir)) {
    result[name] = [type, stat.mode, type === 'file' ? fs.readFileSync(file, 'base64') : '']
  }

  return result
}

const MODES = {
  full: { force: true },
  keys: { force: true, keysOnly: true },
  merge: { merge: true, keysOnly: true }
}

async function homes(t) {
  const source = await createHome(t)
  fs.writeFileSync(path.join(source.signing, 'another'), 'new key')
  const file = path.join(source.home, 'a.tar')
  t.absent((await run(create({ ...source, file, includeApps: true }))).error)
  return { source, file }
}

async function existing(t) {
  const target = await createHome(t)
  fs.writeFileSync(path.join(target.signing, 'default'), 'another secret')
  return target
}

// everything was restored, and everything old is still there
async function complete(t, mode, source, target, label) {
  const link = await readLink(target.store, source.driveKey)
  t.ok(link.writable, label)
  t.alike(link.identity, mode === 'merge' ? target.identity : source.identity, label)
  t.is(fs.readFileSync(path.join(target.signing, 'another'), 'utf8'), 'new key', label)

  const names = siblings(target.platform)
  const [aside] = names.filter((name) => name.startsWith('pear.bak-'))
  t.alike(names, ['pear', aside], label)
  const kept = path.join(path.dirname(target.platform), aside)
  const old = await readLink(
    path.join(kept, 'platform', 'corestores', 'platform-next'),
    target.driveKey
  )
  t.alike(old.identity, target.identity, label)
  t.is(old.big.byteLength, 300_000, label)

  const current = fs.readFileSync(path.join(target.signing, 'default'), 'utf8')
  t.is(current, mode === 'merge' ? 'another secret' : 'encrypted secret', label)
  if (mode !== 'merge') {
    for (const { file } of walk(path.join(kept, 'signing'))) {
      t.is(fs.readFileSync(file, 'utf8'), 'another secret', label)
    }
  }

  t.alike(
    fs.readdirSync(target.signing).sort(),
    ['another', 'default', 'default.public'],
    'no drafts'
  )
}

module.exports = {
  MODES,
  complete,
  contents,
  existing,
  homes,
  createHome,
  emptyHome,
  openStore,
  readLink,
  run,
  snapshot,
  siblings
}
