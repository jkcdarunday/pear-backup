'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { spawnSync } = require('bare-subprocess')
const { create, restore, inspect } = require('..')
const {
  MODES,
  complete,
  contents,
  createHome,
  emptyHome,
  existing,
  homes,
  readLink,
  run
} = require('./helper')

const CALLS = [
  'openSync',
  'mkdirSync',
  'renameSync',
  'copyFileSync',
  'linkSync',
  'writeFileSync',
  'unlinkSync',
  'chmodSync',
  'utimesSync',
  'fsyncSync',
  'symlinkSync',
  'readdirSync'
]

// Runs fn with one of our file system calls failing, as with a full or broken disk: the first that
// is not in done yet. A line that runs many times fails the first three times. Returns which failed.
async function failing(done, fn) {
  const originals = {}
  const seen = new Map()
  let failed = null

  for (const name of CALLS) {
    originals[name] = fs[name]
    fs[name] = (...args) => {
      const caller = new Error().stack.split('\n')[2].trim()
      const times = (seen.get(caller) || 0) + 1
      seen.set(caller, times)
      const call = `${name} ${times} ${caller}`

      // once only, so that cleaning up works
      if (failed === null && times <= 3 && !caller.includes('node_modules') && !done.has(call)) {
        done.add(call)
        failed = call
        throw Object.assign(new Error('injected'), { code: 'EIO' })
      }

      return originals[name](...args)
    }
  }

  try {
    return { ...(await fn()), failed }
  } finally {
    Object.assign(fs, originals)
  }
}

const temporary = () =>
  fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pear-backup-'))

test('create cleans up after any failure', { timeout: 300000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  const before = contents(source.home)
  const left = temporary()
  const done = new Set()

  while (true) {
    const { error, failed, final } = await failing(done, () => run(create({ ...source, file })))
    if (failed === null) {
      t.absent(error)
      break
    }

    if (error === null) {
      // only an optional part failed: the backup is good, or says what it lacks
      t.absent((await run(inspect({ file }))).error, failed)
      const lacks = final.skipped.some(({ reason }) => reason === 'unreadable-keys')
      t.ok(lacks || final.links.length === 1, failed)
      fs.unlinkSync(file)
    }

    t.alike(contents(source.home), before, failed)
    t.alike(temporary(), left, failed)
  }

  t.ok(done.size > 20, `${done.size} failures`)
  t.ok(fs.existsSync(file))
})

for (const [mode, opts] of Object.entries(MODES)) {
  test(`restore undoes any failure, ${mode}`, { timeout: 300000 }, async function (t) {
    const { source, file } = await homes(t)
    const left = temporary()
    let target = await existing(t)
    let before = contents(target.home)
    const done = new Set()

    while (true) {
      const { error, failed } = await failing(done, () =>
        run(restore({ ...target, file, ...opts }))
      )

      if (error === null) {
        // no failure, or one that the storage can live with
        await complete(t, mode, source, target, failed)
        if (failed === null) break
        target = await existing(t)
        before = contents(target.home)
      } else {
        t.ok(error.message.endsWith('injected'), error.message)
        t.alike(contents(target.home), before, failed)
      }

      t.alike(temporary(), left, failed)
    }

    t.ok(done.size > 20, `${done.size} failures`)
  })
}

test('reports when it cannot undo', async function (t) {
  const { source, file } = await homes(t)
  const target = await existing(t)
  const { renameSync } = fs
  let renames = 0
  fs.renameSync = (...args) => {
    if (++renames > 4) throw Object.assign(new Error('injected'), { code: 'EIO' })
    return renameSync(...args)
  }

  const { error } = await run(restore({ ...target, file, force: true }))
  fs.renameSync = renameSync
  t.ok(/Run restore again/.test(error?.message), error?.message)

  const { final } = await run(restore({ ...target, file, force: true }))
  t.ok(final?.resumed)
  await complete(t, 'full', source, target, 'finished')
})

test('several disks', { skip: !fs.existsSync('/dev/shm') }, async function (t) {
  const { source, file } = await homes(t)
  const target = await existing(t)
  const disk = fs.mkdtempSync('/dev/shm/pear-backup-test-')
  t.teardown(() => fs.rmSync(disk, { recursive: true }))
  const stores = path.join(target.platform, 'corestores')
  spawnSync('cp', ['-R', stores, path.join(disk, 'corestores')])
  fs.rmSync(path.join(disk, 'corestores', 'platform-next', 'CORESTORE'))
  fs.rmSync(stores, { recursive: true })
  fs.symlinkSync(path.join(disk, 'corestores'), stores)
  const before = contents(target.home)

  for (const opts of [MODES.keys, MODES.merge]) {
    t.is((await run(restore({ ...target, file, ...opts }))).error?.code, 'ERR_INVALID_INPUT')
    t.alike(contents(target.home), before)
  }

  const { final, error } = await run(restore({ ...target, file, force: true }))
  t.absent(error, 'the link itself is moved')
  t.ok(fs.lstatSync(path.join(final.backup, 'platform', 'corestores')).isSymbolicLink())
  t.ok((await readLink(target.store, source.driveKey)).writable)
})

test('locks are released after success and failure', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  t.absent((await run(create({ ...source, file }))).error)
  t.is((await run(create({ ...source, file }))).error?.code, 'ERR_EXISTS')
  t.absent((await run(create({ ...source, file: file + '2' }))).error)

  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)
  t.is((await run(restore({ ...target, file }))).error?.code, 'ERR_EXISTS')
  t.absent((await run(restore({ ...target, file, force: true }))).error)
  t.ok(
    (await readLink(path.join(target.platform, 'corestores', 'platform-next'), source.driveKey))
      .writable
  )
})
