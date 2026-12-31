'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const { spawnSync } = require('bare-subprocess')
const { create, restore, inspect } = require('..')
const { createHome, emptyHome, openStore, readLink, run, snapshot, siblings } = require('./helper')

test('a store inside another store', async function (t) {
  const source = await createHome(t)
  const inner = path.join(source.app, 'more', 'inner')
  fs.mkdirSync(inner, { recursive: true })
  const store = await openStore(inner)
  const core = store.get({ name: 'inner' })
  await core.append('inner data')
  const { key } = core
  await store.close()

  for (const keysOnly of [false, true]) {
    const file = path.join(source.home, `${keysOnly}.tar`)
    const created = await run(create({ ...source, file, includeApps: true, keysOnly }))
    t.absent(created.error)
    t.is(created.final.links.length, 3)

    for (const force of [false, true]) {
      const target = force ? await createHome(t) : await emptyHome(t)
      const { error } = await run(restore({ ...target, file, force }))
      t.absent(error, `keys only ${keysOnly}, force ${force}`)

      for (const [name, link] of [
        ['', source.appKey],
        ['more/inner', key]
      ]) {
        const dir = path.join(target.platform, 'app-storage', 'by-dkey', 'f00d', name)
        const restored = await openStore(dir)
        const core = restored.get({ key: link })
        await core.ready()
        t.ok(core.writable, name)
        t.is(core.length, keysOnly ? 0 : 1)
        await restored.close()
      }
    }
  }
})

test('directories that are links', async function (t) {
  const source = await createHome(t)
  const disk = await t.tmp()
  const move = (from, name) => {
    t.is(spawnSync('mv', [from, path.join(disk, name)]).status, 0)
    fs.symlinkSync(path.join(disk, name), from)
  }

  move(path.join(source.platform, 'corestores'), 'corestores')
  move(source.platform, 'pear')
  move(source.signing, 'signing')

  const file = path.join(source.home, 'a.tar')
  t.absent((await run(create({ ...source, file }))).error)
  const inside = path.join(disk, 'pear', 'a.tar')
  const refused = await run(create({ ...source, file: inside }))
  t.is(refused.error?.code, 'ERR_INVALID_INPUT', 'inside, seen through the link')

  const target = await createHome(t)
  const elsewhere = await t.tmp()
  t.is(spawnSync('mv', [target.platform, path.join(elsewhere, 'pear')]).status, 0)
  fs.symlinkSync(path.join(elsewhere, 'pear'), target.platform)
  const { final, error } = await run(restore({ ...target, file, force: true }))
  t.absent(error)
  t.is(path.dirname(final.backup), fs.realpathSync(elsewhere), 'on the same disk as the data')
  t.ok(fs.lstatSync(target.platform).isSymbolicLink(), 'still a link')
  t.alike((await readLink(target.store, source.driveKey)).identity, source.identity)
})

test('things that cannot be backed up are reported', async function (t) {
  const source = await createHome(t)
  fs.mkdirSync(path.join(source.platform, 'applings'))
  fs.mkdirSync(path.join(source.platform, 'surprise'))
  fs.symlinkSync('/etc/passwd', path.join(source.platform, 'applings', 'link'))
  spawnSync('mkfifo', [path.join(source.platform, 'applings', 'fifo')])
  fs.mkdirSync(path.join(source.signing, 'directory'))
  fs.symlinkSync('/missing', path.join(source.signing, 'dangling'))

  const file = path.join(source.home, 'a.tar')
  const { final, error } = await run(create({ ...source, file }))
  t.absent(error)
  t.alike(final.skipped.map(({ name, reason }) => [path.basename(name), reason]).sort(), [
    ['app-storage', 'apps'],
    ['dangling', 'not-a-file'],
    ['directory', 'not-a-file'],
    ['fifo', 'not-a-file'],
    ['link', 'not-a-file'],
    ['surprise', 'unknown']
  ])

  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)
  t.alike(fs.readdirSync(path.join(target.platform, 'applings')), [])
})

test('a store whose keys cannot be read', async function (t) {
  const source = await createHome(t)
  const breakStore = (dir) => {
    const db = path.join(dir, 'db')
    for (const name of fs.readdirSync(db)) {
      if (name.startsWith('MANIFEST')) fs.writeFileSync(path.join(db, name), 'broken')
    }
  }

  const file = (name) => path.join(source.home, name)
  breakStore(source.app)
  const apps = await run(
    create({ ...source, file: file('a.tar'), includeApps: true, keysOnly: true })
  )
  t.absent(apps.error, 'one broken app does not stop the rest')
  t.is(
    apps.final.skipped.find(({ reason }) => reason === 'unreadable-keys').name,
    'app-storage/by-dkey/f00d'
  )

  breakStore(source.store)
  const keys = await run(create({ ...source, file: file('b.tar'), keysOnly: true }))
  t.is(keys.error?.code, 'ERR_KEY_EXPORT', 'keys only without the main keys is no backup')
  t.absent(fs.existsSync(file('b.tar')))

  const full = await run(create({ ...source, file: file('c.tar') }))
  t.absent(full.error, 'a full backup still has the files')
  t.ok(full.final.skipped.some(({ reason }) => reason === 'unreadable-keys'))
})

test('nothing to back up', async function (t) {
  const target = await emptyHome(t)
  const file = path.join(target.home, 'a.tar')
  t.is(
    (await run(create({ ...target, file, platform: undefined, signing: undefined }))).error?.code,
    'ERR_NOT_FOUND'
  )
  t.is((await run(create({ ...target, file }))).error?.code, 'ERR_NOT_FOUND')
  t.is((await run(restore({ ...target, file }))).error?.code, 'ERR_NOT_FOUND')
  t.is((await run(inspect({ file }))).error?.code, 'ERR_NOT_FOUND')
  t.absent(fs.existsSync(file))
})

test('signing keys', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  await run(create({ ...source, file }))

  const same = await emptyHome(t)
  fs.mkdirSync(same.signing)
  fs.writeFileSync(path.join(same.signing, 'default'), 'encrypted secret')
  fs.writeFileSync(path.join(same.signing, 'mine'), 'mine')
  const before = snapshot(same.signing)
  const restored = await run(restore({ ...same, file }))
  t.absent(restored.error, 'the same key is no conflict')
  t.alike(restored.final.signingKeys.same, ['default'])
  t.alike(restored.final.signingKeys.added, ['default.public'])
  const after = snapshot(same.signing)
  for (const name of ['default', 'mine']) t.is(after[name], before[name], 'left alone')

  const other = await emptyHome(t)
  fs.mkdirSync(other.signing)
  fs.writeFileSync(path.join(other.signing, 'default'), 'different')
  const refused = await run(restore({ ...other, file }))
  t.is(refused.error?.code, 'ERR_EXISTS')
  t.alike(fs.readdirSync(other.platform), ['pear.lock'])
  t.is(fs.readFileSync(path.join(other.signing, 'default'), 'utf8'), 'different')

  const apart = await emptyHome(t)
  const skipped = await run(restore({ file, platform: apart.platform }))
  t.absent(skipped.error)
  t.alike(skipped.final.signingKeys.skipped, ['default', 'default.public'])
  t.absent(fs.existsSync(apart.signing))
})

test('merge twice, and merge into nothing', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  await run(create({ ...source, file, keysOnly: true }))
  const target = await createHome(t)
  const opts = { ...target, file, merge: true }

  const dry = snapshot(target.home)
  t.absent((await run(restore({ ...opts, dryRun: true }))).error)
  t.alike(snapshot(target.home), dry, 'a dry run changes nothing')

  const first = await run(restore(opts))
  t.absent(first.error)
  const second = await run(restore(opts))
  t.absent(second.error)
  t.ok(
    second.final.merged.every(({ added }) => added === 0),
    'nothing left to add'
  )
  t.is(second.final.backup, null, 'so nothing is replaced')
  t.is((await readLink(target.store, target.driveKey)).big.byteLength, 300_000)

  const empty = await emptyHome(t)
  const created = await run(restore({ ...empty, file, merge: true }))
  t.absent(created.error)
  t.ok(created.final.merged.every((store) => store.created))
  const store = path.join(empty.platform, 'corestores', 'platform-next')
  t.alike((await readLink(store, source.driveKey)).identity, source.identity)
})

test('force several times keeps every earlier version', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  await run(create({ ...source, file }))
  const target = await emptyHome(t)
  await run(restore({ ...target, file }))
  const backups = new Set()

  for (let i = 0; i < 3; i++) {
    const { final, error } = await run(restore({ ...target, file, force: true }))
    t.absent(error)
    t.ok(fs.existsSync(path.join(final.backup, 'platform', 'corestores')))
    backups.add(final.backup)
  }

  t.is(backups.size, 3)
  t.is(siblings(target.platform).length, 4)
})
