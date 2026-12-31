'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const Corestore = require('corestore')
const RocksDB = require('rocksdb-native')
const crypto = require('hypercore-crypto')
const BlindPeer = require('blind-peer')
const { create, restore } = require('..')
const { importKeys } = require('../lib/stores')
const { createHome, emptyHome, openStore, readLink, run, snapshot } = require('./helper')

const PLATFORM_STORE = ['corestores', 'platform-next']

async function blindPeerKey(platform) {
  const peer = new BlindPeer(path.join(platform, 'blind-peer'), { bootstrap: [] })
  await peer.ready()
  const { publicKey } = peer
  await peer.close()

  return publicKey
}

test('keys-only backup restores identities and write access', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  const created = await run(create({ ...source, file, keysOnly: true }))
  t.absent(created.error)
  t.ok(created.final.size < 100_000, 'does not contain data')

  const target = await emptyHome(t)
  const restored = await run(restore({ ...target, file }))
  t.absent(restored.error)
  t.is(restored.final.mode, 'keys')
  t.is(restored.final.links[0].length, source.length, 'tells how far the link was')
  const link = await readLink(path.join(target.platform, ...PLATFORM_STORE), source.driveKey)
  t.alike(link.identity, source.identity)
  t.ok(link.writable)
  t.is(link.length, 0)

  t.alike(await blindPeerKey(target.platform), await blindPeerKey(source.platform))
})

test('keys-only restore from a full backup', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await emptyHome(t)
  const { error } = await run(restore({ ...target, file, keysOnly: true }))
  t.absent(error)
  t.absent(fs.existsSync(path.join(target.platform, 'db')))
  const link = await readLink(path.join(target.platform, ...PLATFORM_STORE), source.driveKey)
  t.ok(link.writable)
  t.is(link.length, 0)
})

test('restored keys sync from a peer, then append without a conflict', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))
  const target = await emptyHome(t)
  await run(restore({ ...target, file }))

  const a = await openStore(source.store)
  const b = await openStore(path.join(target.platform, ...PLATFORM_STORE))
  const ca = a.get({ key: source.driveKey })
  const cb = b.get({ key: source.driveKey })
  await Promise.all([ca.ready(), cb.ready()])
  cb.on('conflict', () => t.fail('conflict'))
  const s1 = a.replicate(true)
  const s2 = b.replicate(false)
  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.pipe(s2).pipe(s1)
  while (cb.length < ca.length) await new Promise((resolve) => cb.once('append', resolve))
  t.is(cb.length, source.length)
  await cb.append('next')
  while (ca.length < cb.length) await new Promise((resolve) => ca.once('append', resolve))
  t.is(ca.length, source.length + 1)
  await Promise.all([a.close(), b.close()])
})

test('merge adds link keys and keeps the existing store', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))

  const target = await createHome(t)
  fs.writeFileSync(path.join(target.signing, 'default'), 'another secret')
  fs.unlinkSync(path.join(target.signing, 'default.public'))
  const { final, error } = await run(restore({ ...target, file, merge: true }))
  t.absent(error)
  const old = path.join(final.backup, 'platform', ...PLATFORM_STORE)
  t.alike((await readLink(old, target.driveKey)).identity, target.identity, 'the old one is kept')
  t.absent((await readLink(old, source.driveKey)).writable, 'and did not change')
  const merged = final.merged.find(({ store }) => store.endsWith('next'))
  t.is(merged.added, 2, 'drive and its content core')
  t.absent(merged.created)

  const own = await readLink(target.store, target.driveKey)
  t.alike(own.identity, target.identity, 'keeps its identity')
  t.is(own.big.byteLength, 300_000, 'keeps its data')
  t.ok((await readLink(target.store, source.driveKey)).writable, 'can write to the added link')

  t.alike(final.signingKeys.kept, ['default'])
  t.is(b4a.toString(fs.readFileSync(path.join(target.signing, 'default'))), 'another secret')
  t.ok(fs.existsSync(path.join(target.signing, 'default.public')))
})

test('merge makes a cached read-only copy of a link writable', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))
  const target = await createHome(t)
  let store = await openStore(target.store)
  const cached = store.get({ key: source.driveKey })
  await cached.ready()
  t.absent(cached.writable)
  const origin = await openStore(source.store)
  const s1 = origin.replicate(true)
  const s2 = store.replicate(false)
  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.pipe(s2).pipe(s1)
  const original = origin.get({ key: source.driveKey })
  await original.ready()
  await cached.download({ start: 0, end: source.length }).done()
  const block = await cached.get(1)
  await Promise.all([origin.close(), store.close()])
  const { error } = await run(restore({ ...target, file, merge: true }))
  t.absent(error)
  store = await openStore(target.store)
  const core = store.get({ key: source.driveKey })
  await core.ready()
  t.ok(core.writable)
  t.is(core.length, source.length, 'keeps its length')
  t.alike(await core.get(1, { wait: false }), block, 'keeps its data')
  await core.append('next')
  t.is(core.length, source.length + 1)
  await store.close()
})

test('merge makes a link writable that was only opened, never synced', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))
  const target = await createHome(t)
  let store = await openStore(target.store)
  const opened = store.get({ key: source.driveKey })
  await opened.ready()
  t.absent(opened.manifest, 'only the key is known')
  await store.close()

  t.absent((await run(restore({ ...target, file, merge: true }))).error)
  store = await openStore(target.store)
  const core = store.get({ key: source.driveKey })
  await core.ready()
  t.ok(core.manifest)
  t.ok(core.writable)
  await core.append('next')
  t.is(core.length, 1)
  await store.close()
})

test('keys of compat cores survive', async function (t) {
  const source = await createHome(t)
  const keyPair = crypto.keyPair()
  const store = new Corestore(source.store, { compat: true })
  const core = store.get({ key: keyPair.publicKey, keyPair, compat: true })
  await core.ready()
  t.alike(core.key, keyPair.publicKey)
  await store.close()
  const file = path.join(source.home, 'keys.tar')
  t.absent((await run(create({ ...source, file, keysOnly: true }))).error)
  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)
  const restored = await openStore(path.join(target.platform, ...PLATFORM_STORE))
  const again = restored.get({ key: keyPair.publicKey })
  await again.ready()
  t.ok(again.writable)
  await restored.close()
})

test('merge refuses a store in a format it does not know', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))

  // before RocksDB, a store was a primary-key file and a directory of cores
  const target = await emptyHome(t)
  const store = path.join(target.platform, ...PLATFORM_STORE)
  fs.mkdirSync(path.join(store, 'cores'), { recursive: true })
  fs.writeFileSync(path.join(store, 'primary-key'), b4a.alloc(32, 7))
  const before = snapshot(store)
  const { error } = await run(restore({ ...target, file, merge: true }))
  t.is(error?.code, 'ERR_KEY_IMPORT')
  t.alike(snapshot(store), before, 'left alone')
})

test('merge refuses a store with data that Corestore cannot open', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  t.absent((await run(create({ ...source, file, includeApps: true }))).error)

  // the way Keet kept its own data in the database of its store
  const target = await createHome(t)
  const rocks = new RocksDB(path.join(target.app, 'db'), { columnFamilies: ['corestore'] })
  const own = rocks.columnFamily('app/own-data')
  await own.ready()
  const batch = own.write()
  batch.put(b4a.from('key'), b4a.from('value')).catch(() => {})
  await batch.flush()
  batch.destroy()
  await own.close()
  await rocks.close()

  const before = snapshot(target.home)
  const { error } = await run(restore({ ...target, file, keysOnly: true, merge: true }))
  t.is(error?.code, 'ERR_KEY_IMPORT')
  t.ok(error?.message.includes('app-storage/by-dkey/f00d, nothing was changed'), error?.message)
  t.alike(snapshot(target.home), before, 'nothing changed')

  // a backup without apps does not need that store
  const without = path.join(source.home, 'b.tar')
  t.absent((await run(create({ ...source, file: without }))).error)
  const merged = await run(restore({ ...target, file: without, keysOnly: true, merge: true }))
  t.absent(merged.error)

  // and such a store is backed up and restored as it is
  const full = path.join(target.home, 'c.tar')
  t.absent((await run(create({ ...target, file: full, includeApps: true }))).error)
  const other = await emptyHome(t)
  t.absent((await run(restore({ ...other, file: full }))).error)
})

test('links of others are not in a backup', async function (t) {
  const source = await createHome(t)
  const other = await createHome(t)
  const a = await openStore(source.store)
  const b = await openStore(other.store)
  const cached = a.get({ key: other.driveKey })
  const original = b.get({ key: other.driveKey })
  await Promise.all([cached.ready(), original.ready()])
  const s1 = a.replicate(true)
  const s2 = b.replicate(false)
  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.pipe(s2).pipe(s1)
  await cached.download({ start: 0, end: other.length }).done()
  await Promise.all([a.close(), b.close()])

  for (const keysOnly of [false, true]) {
    const file = path.join(source.home, `${keysOnly}.tar`)
    const created = await run(create({ ...source, file, keysOnly }))
    t.absent(created.error)
    t.is(created.final.links.length, 1)

    const target = await emptyHome(t)
    t.absent((await run(restore({ ...target, file }))).error)
    const link = await openStore(path.join(target.platform, ...PLATFORM_STORE))
    const core = link.get({ key: other.driveKey })
    await core.ready()
    t.absent(core.writable)
    t.is(core.length, keysOnly ? 0 : other.length)
    await link.close()
  }
})

test('keys of cores with several signers survive', async function (t) {
  const source = await createHome(t)
  const keyPair = crypto.keyPair()
  const signer = (publicKey, n) => ({
    signature: 'ed25519',
    namespace: b4a.alloc(32, n),
    publicKey
  })
  const manifest = {
    version: 1,
    hash: 'blake2b',
    allowPatch: false,
    quorum: 1,
    signers: [signer(keyPair.publicKey, 1), signer(crypto.keyPair().publicKey, 2)]
  }

  const store = await openStore(source.store)
  const core = store.get({ manifest, keyPair })
  await core.ready()
  const { key } = core
  t.ok(core.writable)
  await store.close()

  const file = path.join(source.home, 'keys.tar')
  const created = await run(create({ ...source, file, keysOnly: true }))
  t.absent(created.error)
  t.is(created.final.links.length, 2)

  for (const merge of [false, true]) {
    const target = merge ? await createHome(t) : await emptyHome(t)
    const { error } = await run(restore({ ...target, file, merge }))
    t.absent(error)
    const restored = await openStore(path.join(target.platform, ...PLATFORM_STORE))
    const again = restored.get({ key })
    await again.ready()
    t.ok(again.writable)
    t.is(again.manifest.signers.length, 2)
    await restored.close()
  }
})

test('a store that does not open is an error, also when it has no cores', async function (t) {
  const dir = await t.tmp()
  fs.mkdirSync(path.join(dir, 'db'))
  fs.writeFileSync(path.join(dir, 'db', 'CURRENT'), 'broken')
  await t.exception(importKeys(dir, { layout: 'nested', seed: 'dd'.repeat(32), cores: [] }))
})
