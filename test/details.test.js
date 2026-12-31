'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const fsx = require('fs-native-extensions')
const RocksDB = require('rocksdb-native')
const Corestore = require('corestore')
const { spawnSync } = require('bare-subprocess')
const { create, restore, inspect } = require('..')
const { walk } = require('../lib/files')
const cleanup = require('../lib/cleanup')
const { ArchiveWriter } = require('../lib/archive')
const {
  MODES,
  contents,
  createHome,
  emptyHome,
  existing,
  homes,
  readLink,
  run,
  siblings
} = require('./helper')

const mode = (file) => fs.statSync(file).mode & 0o777

test('nothing private can be read by others', async function (t) {
  const { source, file } = await homes(t)

  for (const opts of Object.values(MODES)) {
    const target = await existing(t)
    const { writeFileSync, mkdirSync } = fs
    const loose = []
    // also what exists only for a moment
    fs.writeFileSync = (file, data, opts) => {
      writeFileSync(file, data, opts)
      if (mode(file) & 0o077) loose.push(file)
    }

    fs.mkdirSync = (dir, opts) => {
      mkdirSync(dir, opts)
      const ours = /\.(bak|restore)-[^/]*$/.test(dir)
      if (ours && mode(dir) & 0o077) loose.push(dir)
    }

    const { final, error } = await run(restore({ ...target, file, ...opts }))
    Object.assign(fs, { writeFileSync, mkdirSync })
    t.absent(error)
    t.alike(loose, [])
    t.is(mode(final.backup), 0o700)

    const kept = path.join(final.backup, 'signing')
    if (fs.existsSync(kept)) {
      t.is(mode(kept), 0o700)
      for (const { file } of walk(kept)) t.is(mode(file), 0o600)
    }
  }

  const target = await emptyHome(t)
  await run(restore({ ...target, file }))
  t.is(mode(target.signing), 0o700)

  const keys = await emptyHome(t)
  await run(restore({ ...keys, file, keysOnly: true }))
  for (const dir of ['corestores', 'corestores/platform-next']) {
    t.is(mode(path.join(keys.platform, dir)), 0o700, dir)
  }

  t.ok(
    (await readLink(path.join(target.platform, 'corestores', 'platform-next'), source.driveKey))
      .writable
  )
})

test('everything is on disk before the journal, and what moved before it goes', async function (t) {
  const { file } = await homes(t)

  for (const opts of Object.values(MODES)) {
    const target = await existing(t)
    const journal = target.platform + '.restore.json'
    const { openSync, closeSync, fsyncSync, renameSync, rmSync } = fs
    const opened = new Map()
    let synced = new Set()
    let staged = null

    fs.openSync = (file, ...args) => {
      const fd = openSync(file, ...args)
      opened.set(fd, file)
      return fd
    }

    fs.fsyncSync = (fd) => {
      fsyncSync(fd)
      synced.add(opened.get(fd))
    }

    fs.renameSync = (from, to) => {
      if (to === journal) {
        const staging = path.dirname(from)
        staged = [...walk(staging)].filter(({ type }) => type !== 'other').map(({ file }) => file)
        t.alike(
          staged.filter((file) => !synced.has(file)),
          [],
          'all contents'
        )
        t.ok(synced.has(staging))
        synced = new Set()
      } else if (staged !== null && synced !== null && !synced.has(path.dirname(journal))) {
        t.fail('the journal itself comes before the first change')
      }

      if (from.endsWith('.restore')) t.ok(synced.has(from), 'signing key')
      renameSync(from, to)
    }

    fs.rmSync = (file, ...args) => {
      if (file === journal) {
        t.ok(synced.has(target.platform) || synced.has(path.join(target.platform, 'corestores')))
        t.ok(synced.has(target.signing))
        const old = [...synced].find((dir) => dir.includes('.bak-') && dir.includes('platform'))
        t.ok(old, 'what was moved aside')
        synced = new Set()
      }

      rmSync(file, ...args)
    }

    const { error } = await run(restore({ ...target, file, ...opts }))
    Object.assign(fs, { openSync, closeSync, fsyncSync, renameSync, rmSync })
    t.absent(error)
    t.ok(staged)
    t.ok(synced.has(path.dirname(journal)), 'the end is on disk too')
  }
})

test('an undone restore leaves no new directories, and the modes there were', async function (t) {
  const { file } = await homes(t)
  const { renameSync } = fs
  const failOn = (name) => {
    fs.renameSync = (from, to) => {
      if (path.basename(to) === name && to.includes('/.pear/') && from.endsWith('.restore')) {
        fs.renameSync = renameSync
        throw new Error('injected')
      }

      return renameSync(from, to)
    }
  }

  const empty = await emptyHome(t)
  failOn('default')
  const first = await run(restore({ ...empty, file }))
  fs.renameSync = renameSync
  t.is(first.error?.message, 'injected')
  t.absent(fs.existsSync(empty.signing))
  t.alike(siblings(empty.platform), ['pear'])

  const target = await existing(t)
  fs.chmodSync(path.join(target.signing, 'default'), 0o666)
  const before = contents(target.home)
  failOn('another')
  const second = await run(restore({ ...target, file, force: true }))
  fs.renameSync = renameSync
  t.is(second.error?.message, 'injected')
  t.alike(contents(target.home), before)
})

test('results say what happened', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  fs.mkdirSync(path.join(source.platform, 'applings', 'sub'), { recursive: true })
  fs.writeFileSync(path.join(source.platform, 'applings', 'a'), '12345')
  fs.writeFileSync(path.join(source.platform, 'applings', 'sub', 'b'), '123')

  const dry = await create({ ...source, file, dryRun: true })
  const created = await create({ ...source, file })
  for (const result of [dry, created, await inspect({ file })]) {
    const applings = result.components.find(({ component }) => component === 'applings')
    t.alike(applings, { component: 'applings', files: 2, bytes: 8 })
    t.is(result.mode, 'full')
    t.alike(result.signingKeys, ['default', 'default.public'])
  }

  t.is(created.size, fs.statSync(file).size)
  t.is((await inspect({ file })).size, created.size)
  t.is((await inspect({ file: path.relative(os.cwd(), file) })).file, file)

  const target = await emptyHome(t)
  const restored = await restore({ ...target, file })
  t.is(restored.resumed, false)
  t.alike(restored.replaced, [])
  const again = await restore({ ...target, file, keysOnly: true, force: true })
  t.alike(again.merged, [])
  t.ok(again.replaced.includes('corestores/platform-next'))
  t.ok(again.backup)

  const would = await restore({ ...target, file, force: true, dryRun: true })
  t.alike(would.replaced, ['applings', 'blind-peer', 'corestores', 'db'])
  t.is(would.backup, null)
})

test('only signing keys, only a platform directory, and a component that is a file', async function (t) {
  const source = await createHome(t)
  const file = (name) => path.join(source.home, name)

  const missing = path.join(source.home, 'missing')
  const { platform, signing } = await emptyHome(t)
  fs.mkdirSync(signing)
  fs.writeFileSync(path.join(signing, 'key'), 'secret')
  const keys = spawnSync(
    os.execPath(),
    [path.join(__dirname, '..', 'bin.js'), 'create', file('keys.tar'), '--json'],
    { env: { HOME: path.dirname(signing), PATH: os.getEnv('PATH') } }
  )
  t.is(keys.status, 0, keys.stdout.toString())
  t.absent(fs.existsSync(platform))
  t.alike((await inspect({ file: file('keys.tar') })).signingKeys, ['key'])

  fs.writeFileSync(path.join(source.platform, 'applings'), 'a file')
  const only = await create({ platform: source.platform, file: file('platform.tar') })
  t.alike(only.signingKeys, [])
  t.ok(only.skipped.some(({ reason }) => reason === 'signing-dir'))
  const target = await emptyHome(t)
  await restore({ ...target, file: file('platform.tar') })
  t.is(fs.readFileSync(path.join(target.platform, 'applings'), 'utf8'), 'a file')

  const nowhere = await run(create({ ...source, file: path.join(missing, 'a.tar') }))
  t.is(nowhere.error?.code, 'ERR_NOT_FOUND')
})

test('broken links are not mistaken for missing data', async function (t) {
  const { source, file } = await homes(t)
  const other = path.join(source.home, 'b.tar')
  const link = path.join(source.home, 'link')
  fs.symlinkSync('/not/mounted', link)

  const code = async (promise) => (await run(promise)).error?.code
  t.is(await code(create({ platform: link, file: other })), 'ERR_NOT_FOUND')
  t.is(await code(create({ ...source, signing: link, file: other })), 'ERR_NOT_FOUND')
  t.is(await code(restore({ platform: link, file })), 'ERR_NOT_FOUND')
  t.is(await code(restore({ ...source, signing: link, file })), 'ERR_NOT_FOUND')

  fs.symlinkSync('/not/mounted', path.join(source.platform, 'applings'))
  t.is(await code(create({ ...source, file: other })), 'ERR_NOT_FOUND')
  t.absent(fs.existsSync(other))

  const target = await emptyHome(t)
  fs.mkdirSync(target.signing)
  fs.symlinkSync('/not/mounted', path.join(target.signing, 'default'))
  t.is(await code(restore({ ...target, file, force: true })), 'ERR_EXISTS')
  t.ok(fs.lstatSync(path.join(target.signing, 'default')).isSymbolicLink())
})

test('merge copies everything beside the keys', async function (t) {
  const { source, file } = await homes(t)
  const target = await createHome(t)
  fs.symlinkSync('settings.json', path.join(target.app, 'link'))
  fs.mkdirSync(path.join(target.app, 'sub', 'empty'), { recursive: true })
  fs.mkdirSync(path.join(target.app, 'private'), { mode: 0o700 })
  fs.writeFileSync(path.join(target.app, 'sub', 'file'), 'x', { mode: 0o640 })
  fs.utimesSync(path.join(target.app, 'sub', 'file'), 1_600_000_000, 1_600_000_000)

  const { final, error } = await run(restore({ ...target, file, ...MODES.merge }))
  t.absent(error)
  t.is(final.merged.length, 3)
  t.is(fs.readFileSync(path.join(target.app, 'settings.json'), 'utf8'), '{}')
  t.is(fs.readlinkSync(path.join(target.app, 'link')), 'settings.json')
  t.ok(fs.existsSync(path.join(target.app, 'sub', 'empty')))
  t.is(mode(path.join(target.app, 'sub', 'file')), 0o640)
  t.is(mode(path.join(target.app, 'private')), 0o700)
  t.is(mode(target.app), 0o700)
  t.is(fs.statSync(path.join(target.app, 'sub', 'file')).mtime.getTime(), 1_600_000_000_000)

  // what is shared with the old stores is only what RocksDB never changes
  const inodes = new Map([...walk(final.backup)].map((entry) => [entry.stat.ino, entry]))
  for (const { type, stat, base } of walk(target.platform)) {
    if (type === 'file' && inodes.has(stat.ino)) t.ok(/\.(sst|blob)$/.test(base), base)
  }

  t.ok((await readLink(target.store, source.driveKey)).writable)

  const odd = await createHome(t)
  spawnSync('mkfifo', [path.join(odd.app, 'fifo')])
  const before = contents(odd.home)
  const refused = await run(restore({ ...odd, file, ...MODES.merge }))
  t.is(refused.error?.code, 'ERR_INVALID_INPUT')
  t.alike(contents(odd.home), before)
})

test('no file stays open', { skip: !fs.existsSync('/proc/self/fd') }, async function (t) {
  const { source, file } = await homes(t)
  const target = await emptyHome(t)
  const open = () => fs.readdirSync('/proc/self/fd').length
  const damaged = path.join(source.home, 'damaged.tar')
  fs.writeFileSync(damaged, fs.readFileSync(file).subarray(0, 100_000))

  const cycle = async () => {
    fs.rmSync(damaged + '.new', { force: true })
    await create({ ...source, file: damaged + '.new' })
    await inspect({ file })
    await run(inspect({ file: damaged }))
    await run(create({ ...source, file }))
    await new ArchiveWriter(damaged + '.other').abort(new Error('failed'))
    await restore({ ...target, file, force: true })
    await run(restore({ ...target, file: damaged, force: true }))
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  await cycle()
  const before = open()
  for (let i = 0; i < 3; i++) await cycle()
  t.is(open(), before)
})

test('an interrupt later on leaves alone what is not ours', async function (t) {
  const { source, file } = await homes(t)
  const target = await emptyHome(t)
  const { mkdirSync, mkdtempSync } = fs
  const temporary = []
  fs.mkdtempSync = (prefix) => {
    const dir = mkdtempSync(prefix)
    temporary.push(dir)
    return dir
  }
  fs.mkdirSync = (dir, opts) => {
    if (/\.restore-[^/]*$/.test(dir)) temporary.push(dir)
    return mkdirSync(dir, opts)
  }

  const another = path.join(source.home, 'b.tar')
  await create({ ...source, file: another })
  await restore({ ...target, file })
  Object.assign(fs, { mkdirSync, mkdtempSync })
  t.ok(temporary.length > 3)

  const failed = new ArchiveWriter(path.join(source.home, 'c.tar'))
  await failed.abort(new Error('failed'))
  temporary.push(another + '.partial', path.join(source.home, 'c.tar.partial'))

  // the same names again, by someone else
  const isFile = (name) => name.endsWith('.partial')
  for (const name of temporary) {
    if (isFile(name)) fs.writeFileSync(name, 'precious')
    else fs.mkdirSync(name)
  }

  const before = [contents(source.home), contents(target.home)]
  cleanup.run()
  t.alike([contents(source.home), contents(target.home)], before)
  for (const name of temporary) {
    t.ok(fs.existsSync(name), name)
    fs.rmSync(name, { recursive: true, force: true })
  }
})

test('keys are read without touching anything', async function (t) {
  const source = await createHome(t)
  fs.mkdirSync(path.join(source.store, 'db', 'directory'))
  fs.mkdirSync(path.join(source.platform, 'corestores', 'no-seed'), { recursive: true })
  const { copyFileSync, rmSync } = fs
  const copied = []
  const extra = []
  fs.copyFileSync = (from, to) => {
    copied.push(from)
    copyFileSync(from, to)
  }
  fs.rmSync = (dir, opts) => {
    if (path.basename(dir).startsWith('pear-backup-')) {
      const names = new Set(copied.map((file) => path.basename(file)))
      const made = fs
        .readdirSync(dir)
        .filter((name) => !names.has(name) && !/\.(sst|blob)$/.test(name))
      extra.push(...made)
    }
    rmSync(dir, opts)
  }

  const { error } = await run(
    create({ ...source, file: path.join(source.home, 'a.tar'), keysOnly: true })
  )
  Object.assign(fs, { copyFileSync, rmSync })
  t.absent(error)
  t.ok(copied.length > 0)
  t.absent(
    copied.some((file) => path.basename(file) === 'LOCK'),
    'which Windows would refuse'
  )
  t.alike(extra, [], 'the view is read-only')

  // every store that is opened is closed again, also after a failure
  const { ready, close } = Corestore.prototype
  const opened = new Set()
  Corestore.prototype.ready = function () {
    opened.add(this)
    return ready.call(this)
  }
  t.teardown(() => Object.assign(Corestore.prototype, { ready, close }))
  const file = path.join(source.home, 'keys.tar')
  await create({ ...source, file, keysOnly: true })
  await restore({ ...(await emptyHome(t)), file })
  t.ok(opened.size > 2)
  t.ok(
    [...opened].every((store) => store.closed),
    'no store stays open'
  )
  Object.assign(Corestore.prototype, { ready, close })

  const db = new RocksDB(path.join(source.platform, 'corestores', 'no-seed', 'db'))
  await db.ready()
  await db.close()
  const open = () => fs.readdirSync('/proc/self/fd').length
  const attempt = () =>
    run(create({ ...source, file: path.join(source.home, 'b.tar'), keysOnly: true }))
  await attempt()
  const before = fs.existsSync('/proc/self/fd') && open()
  for (let i = 0; i < 3; i++) t.is((await attempt()).error?.code, 'ERR_KEY_EXPORT')
  if (before) t.is(open(), before)
})

test('a lock of an app is not ours to take', async function (t) {
  const source = await createHome(t)
  const lock = path.join(source.app, 'LOCK')
  fs.writeFileSync(lock, '')
  const fd = fs.openSync(lock, 'r+')
  t.ok(fsx.tryLock(fd))
  const { error } = await run(
    create({ ...source, file: path.join(source.home, 'a.tar'), includeApps: true })
  )
  t.absent(error)
  fs.closeSync(fd)
})

test(
  'stops a tool that hangs',
  { skip: !fs.existsSync('/proc/self'), timeout: 60000 },
  async function (t) {
    const dir = await t.tmp()
    const pid = path.join(dir, 'pid')
    const script = `#!/bin/sh
[ "$1" = --version ] && exit 0
echo $$ > "${pid}"
head -c 5000 /dev/zero | tr '\\0' x
exec sleep 20 2>&-
`
    fs.writeFileSync(path.join(dir, 'age'), script, { mode: 0o755 })
    const PATH = os.getEnv('PATH')
    os.setEnv('PATH', dir + ':' + PATH)
    t.teardown(() => os.setEnv('PATH', PATH))
    const file = path.join(dir, 'a.tar')
    fs.writeFileSync(file, 'x')

    const start = Date.now()
    const { error } = await run(inspect({ file, encryption: 'age' }))
    t.absent(fs.existsSync('/proc/' + fs.readFileSync(pid, 'utf8').trim()), 'it is gone')
    t.ok(Date.now() - start < 10000)
    t.is(error?.code, 'ERR_INVALID_BACKUP')
  }
)
