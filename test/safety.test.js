'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const RocksDB = require('rocksdb-native')
const { spawnSync } = require('bare-subprocess')
const { create, restore, inspect } = require('..')
const { ArchiveWriter } = require('../lib/archive')
const { createHome, emptyHome, openStore, readLink, run, snapshot, siblings } = require('./helper')

test('restore stops at existing data and changes nothing', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await createHome(t)
  const before = [snapshot(target.platform), snapshot(target.signing), siblings(target.platform)]

  for (const opts of [{}, { keysOnly: true }]) {
    const { error } = await run(restore({ ...target, file, ...opts }))
    t.is(error.code, 'ERR_EXISTS')

    t.alike(
      [snapshot(target.platform), snapshot(target.signing), siblings(target.platform)],
      before
    )
  }
})

test('force moves existing data aside, where it still works', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await createHome(t)
  fs.writeFileSync(path.join(target.signing, 'default'), 'another secret')
  const { final, error } = await run(restore({ ...target, file, force: true }))
  t.absent(error)
  t.alike((await readLink(target.store, source.driveKey)).identity, source.identity)

  const old = path.join(final.backup, 'platform', 'corestores', 'platform-next')
  t.ok(fs.existsSync(path.join(old, 'CORESTORE')), 'device file moved along')
  const link = await readLink(old, target.driveKey)
  t.alike(link.identity, target.identity, 'old store opens after the move')
  t.is(link.big.byteLength, 300_000)
  t.is(
    b4a.toString(fs.readFileSync(path.join(final.backup, 'signing', 'default'))),
    'another secret'
  )
  t.is(b4a.toString(fs.readFileSync(path.join(target.signing, 'default'))), 'encrypted secret')
  t.ok(fs.existsSync(path.join(target.platform, 'by-dkey')), 'runtime files stay')
  t.ok(fs.existsSync(path.join(target.platform, 'app-storage')), 'not in the backup, so it stays')
})

test('force with keys only', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))
  const target = await createHome(t)
  const { final, error } = await run(restore({ ...target, file, force: true }))
  t.absent(error)
  t.alike((await readLink(target.store, source.driveKey)).identity, source.identity)
  const old = path.join(final.backup, 'platform', 'corestores', 'platform-next')
  t.alike((await readLink(old, target.driveKey)).identity, target.identity)
})

test('refuses while a store or Pear is in use', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  t.absent((await run(create({ ...source, file }))).error)

  const other = path.join(source.home, 'other.tar')
  const store = await openStore(source.store)

  for (const op of [
    () => create({ ...source, file: other }),
    () => restore({ ...source, file, force: true }),
    () => restore({ ...source, file, keysOnly: true, force: true }),
    () => restore({ ...source, file, keysOnly: true, merge: true })
  ]) {
    t.is((await run(op())).error.code, 'ERR_LOCKED')
  }

  await store.close()

  const db = new RocksDB(path.join(source.platform, 'db'))
  await db.ready()
  t.is((await run(create({ ...source, file: other }))).error.code, 'ERR_LOCKED', 'plain RocksDB')
  await db.close()

  // a store that has not been opened since it was restored has no device file
  const nested = new RocksDB(path.join(source.platform, 'app-storage', 'new', 'db'))
  await nested.ready()
  const apps = await run(create({ ...source, file: other, includeApps: true }))
  t.is(apps.error?.code, 'ERR_LOCKED', 'RocksDB in a store')
  await nested.close()

  t.absent(fs.existsSync(other))
  t.absent(fs.existsSync(other + '.partial'))
  t.ok((await readLink(source.store, source.driveKey)).writable, 'store still opens')
})

test('a damaged backup changes nothing', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const content = fs.readFileSync(file)
  const target = await createHome(t)
  const before = [snapshot(target.platform), siblings(target.platform)]

  const attempt = async (label, data) => {
    fs.writeFileSync(file, data)

    for (const opts of [
      { force: true },
      { force: true, keysOnly: true },
      { dryRun: true, force: true }
    ]) {
      const { error } = await run(restore({ ...target, file, ...opts }))
      t.is(error?.code, 'ERR_INVALID_BACKUP', label)
    }

    t.is((await run(inspect({ file }))).error?.code, 'ERR_INVALID_BACKUP', label)
    t.alike([snapshot(target.platform), siblings(target.platform)], before, label)
  }

  const sums = content.lastIndexOf('SHA256SUMS')
  await attempt('empty', b4a.alloc(0))
  await attempt('not a tar', b4a.alloc(5000, 'x'))
  await attempt('cut off in an entry', content.subarray(0, content.byteLength >> 1))
  await attempt('cut off between entries', content.subarray(0, sums))

  await attempt(
    'no checksums, but a proper end',
    b4a.concat([content.subarray(0, sums), b4a.alloc(1024)])
  )

  const changed = b4a.from(content)
  changed[content.indexOf('encrypted secret')] ^= 1
  await attempt('changed signing key', changed)
  const flipped = b4a.from(content)
  const data = content.indexOf('bigbigbig')
  t.ok(data > 0)
  flipped[data + 5] ^= 1
  await attempt('changed data', flipped)
})

test('is a tar that standard tools read and verify', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file, includeApps: true }))
  const dir = await t.tmp()
  const sh = (cmd, ...args) => spawnSync(cmd, args, { cwd: dir })
  t.is(sh('tar', '-xf', file).status, 0)
  for (const name of ['manifest.json', 'keys.json', 'SHA256SUMS']) {
    t.is(fs.statSync(path.join(dir, name)).mode & 0o077, 0, name)
  }

  const check = sh('sha256sum', '--strict', '-c', 'SHA256SUMS')
  t.is(check.status, 0, check.stderr.toString())
  const store = path.join(dir, 'platform', 'corestores', 'platform-next')
  t.ok((await readLink(store, source.driveKey)).writable, 'opens when extracted by hand')
})

test('dry runs change nothing', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  fs.unlinkSync(path.join(source.platform, 'pear.lock'))
  const before = snapshot(source.platform)
  const created = await run(create({ ...source, file, dryRun: true }))
  t.absent(created.error)
  t.absent(fs.existsSync(file))
  t.alike(snapshot(source.platform), before)

  await run(create({ ...source, file }))
  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file, dryRun: true }))).error)
  t.absent(fs.existsSync(target.platform))
  t.absent(fs.existsSync(target.signing))
})

test('refuses paths that leave the target', async function (t) {
  const meta = {
    format: 1,
    mode: 'full',
    platform: Bare.platform,
    components: [],
    deviceFiles: []
  }

  const dir = await t.tmp()
  const names = [
    'platform/../../evil',
    'signing/../evil',
    '/evil',
    'platform/bin/evil',
    'signing/a/b',
    'platform/db/../../../evil'
  ]

  let i = 0
  for (const name of names) {
    const file = path.join(dir, `${i++}.tar`)
    const writer = new ArchiveWriter(file)
    await writer.json('manifest.json', meta)
    await writer.json('keys.json', { stores: [] })
    await writer.json(name, 'evil')
    await writer.finish()
    const target = await emptyHome(t)
    const { error } = await run(restore({ ...target, file }))
    t.is(error?.code, 'ERR_INVALID_BACKUP', name)
    t.absent(fs.existsSync(path.join(target.home, 'evil')))
  }
})

test('never overwrites a backup, or writes one inside the Pear directory', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  fs.writeFileSync(file, 'precious')
  t.is((await run(create({ ...source, file }))).error.code, 'ERR_EXISTS')
  t.is(b4a.toString(fs.readFileSync(file)), 'precious')
  const inside = path.join(source.platform, 'corestores', 'x.tar')
  t.is((await run(create({ ...source, file: inside }))).error.code, 'ERR_INVALID_INPUT')
})

test('merge needs keys only, and excludes force', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await emptyHome(t)

  for (const opts of [{ merge: true }, { merge: true, keysOnly: true, force: true }]) {
    t.is((await run(restore({ ...target, file, ...opts }))).error.code, 'ERR_INVALID_INPUT')
  }
})
