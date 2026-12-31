'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const { spawnSync } = require('bare-subprocess')
const { create, restore, inspect } = require('..')
const { createHome, emptyHome, openStore, readLink, run, snapshot, siblings } = require('./helper')

test('full backup and restore to a new machine', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  const before = snapshot(source.platform)

  const created = await run(create({ ...source, file }))
  t.absent(created.error)
  t.alike(snapshot(source.platform), before, 'source is unchanged')
  t.alike(
    siblings(file),
    siblings(file).filter((n) => !n.endsWith('.partial')),
    'no partial left'
  )
  t.is(fs.statSync(file).mode & 0o777, 0o600, 'backup is private')
  t.is(created.final.links.length, 1, 'content core is not a link')
  t.ok(
    created.final.skipped.some(({ reason }) => reason === 'apps'),
    'reports that apps are left out'
  )

  const target = await emptyHome(t)
  const restored = await run(restore({ ...target, file }))
  t.absent(restored.error)
  t.is(restored.final.backup, null)
  t.alike(siblings(target.platform), ['pear'], 'no staging left')
  const store = path.join(target.platform, 'corestores', 'platform-next')
  t.absent(fs.existsSync(path.join(store, 'CORESTORE')), 'device file is not restored')
  t.absent(fs.existsSync(path.join(target.platform, 'by-dkey')), 'runtime files are not restored')
  t.absent(fs.existsSync(path.join(target.platform, 'app-storage')))

  const link = await readLink(store, source.driveKey)
  t.alike(link.identity, source.identity)
  t.is(link.length, source.length)
  t.ok(link.writable)
  t.is(link.big.byteLength, 300_000)
  t.alike(await readLink(store, source.driveKey), link, 'opens again')
  t.alike((await readLink(source.store, source.driveKey)).identity, source.identity, 'source opens')
  t.is(b4a.toString(fs.readFileSync(path.join(target.signing, 'default'))), 'encrypted secret')
  t.is(fs.statSync(path.join(target.signing, 'default')).mode & 0o777, 0o600)
})

test('app storage is included on request, and keeps files beside a store', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'apps.tar')
  const created = await run(create({ ...source, file, includeApps: true }))
  t.absent(created.error)
  t.is(created.final.links.length, 2)

  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)
  const dir = path.join(target.platform, 'app-storage', 'by-dkey', 'f00d')
  const store = await openStore(dir)
  const core = store.get({ name: 'app' })
  await core.ready()
  t.alike(core.key, source.appKey)
  t.is(b4a.toString(await core.get(0)), 'app data')
  await store.close()
  t.ok(fs.existsSync(path.join(dir, 'settings.json')), 'not moved into db by hypercore-storage')
})

test('inspect shows contents without secrets', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'inspect.tar')
  await run(create({ ...source, file }))
  const { final, error } = await run(inspect({ file }))
  t.absent(error)
  t.is(final.links[0].length, source.length)
  t.alike(final.signingKeys, ['default', 'default.public'])
  const text = JSON.stringify(final)
  t.absent(/secretKey|seed/.test(text))
})

test('a copied CORESTORE is refused, one left out is recreated', async function (t) {
  const source = await createHome(t)
  const copy = path.join(source.home, 'copy')
  t.is(spawnSync('cp', ['-Rp', source.store, copy]).status, 0)
  await t.exception(openStore(copy), /device file/i)

  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await emptyHome(t)
  await run(restore({ ...target, file }))
  const store = path.join(target.platform, 'corestores', 'platform-next')
  t.absent(fs.existsSync(path.join(store, 'CORESTORE')))
  t.ok((await readLink(store, source.driveKey)).writable)
  t.ok(fs.existsSync(path.join(store, 'CORESTORE')), 'recreated by corestore')
  t.ok((await readLink(store, source.driveKey)).writable, 'and accepted from then on')
})
