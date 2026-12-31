'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { isLinux, isMac } = require('which-runtime')
const files = require('../lib/files')
const dirs = require('../lib/dirs')
const encryption = require('../lib/encryption')
const { platformDir, signingDir } = require('../lib/constants')

test('files that must not be in a backup', async function (t) {
  const dir = await t.tmp()
  const write = (name, content = '') => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }

  const device = 'device/platform=linux\ndevice/inode=1\ndevice/created=1\n'
  write('store/CORESTORE', device)
  write('store/db/CURRENT')
  write('store/db/LOCK')
  write('store/db/LOG')
  write('store/db/LOG.old.123')
  write('store/db/000001.sst')
  write('store/db/CATALOG')
  write('largest', device.padEnd(4096, 'x'))
  write('renamed', device)
  write('app/LOCK', 'belongs to an app')
  write('app/LOG', 'belongs to an app')
  write('app/CORESTORE', 'not a device file')
  write('app/large', device + 'x'.repeat(5000))
  write('app/mentions', 'the device/inode= line of another file')

  const excluded = [...files.walk(dir)].filter(files.isExcluded).map(({ name }) => name)
  t.alike(excluded, [
    'largest',
    'renamed',
    'store/CORESTORE',
    'store/db/LOCK',
    'store/db/LOG',
    'store/db/LOG.old.123'
  ])
})

test('walk is sorted, parents first, and does not follow links', async function (t) {
  const dir = await t.tmp()
  fs.mkdirSync(path.join(dir, 'b', 'c'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'b', 'c', 'file'), '')
  fs.writeFileSync(path.join(dir, 'a'), '')
  fs.symlinkSync('..', path.join(dir, 'b', 'loop'))
  t.alike(
    [...files.walk(dir)].map(({ name, type }) => [name, type]),
    [
      ['a', 'file'],
      ['b', 'directory'],
      ['b/c', 'directory'],
      ['b/c/file', 'file'],
      ['b/loop', 'other']
    ]
  )
})

test('isEmpty and exists', async function (t) {
  const dir = await t.tmp()
  const missing = path.join(dir, 'missing')
  t.absent(files.exists(missing))
  t.ok(files.isEmpty(missing))
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true })
  t.ok(files.isEmpty(dir), 'only directories')

  fs.symlinkSync(missing, path.join(dir, 'a', 'b', 'dangling'))
  t.ok(files.exists(path.join(dir, 'a', 'b', 'dangling')), 'a link is something')
  t.absent(files.isEmpty(dir))
  t.absent(files.isEmpty(path.join(dir, 'a', 'b', 'dangling')))
  fs.writeFileSync(path.join(dir, 'file'), '')
  t.absent(files.exists(path.join(dir, 'file', 'below')), 'below a file')
})

test('directories', async function (t) {
  const dir = await t.tmp()
  const home = os.homedir()
  t.alike(dirs({}), { platform: platformDir(), signing: signingDir() })
  t.alike(dirs({ platform: dir }), { platform: dir, signing: null }, 'not the keys at home')
  t.alike(dirs({ signing: dir }), { platform: platformDir(), signing: dir })
  t.alike(dirs({ platform: dir, signing: dir }), { platform: dir, signing: dir })
  t.is(dirs({ platform: 'relative' }).platform, path.resolve('relative'))
  t.exception(() => dirs({ signing: '' }), /must not be empty/)

  t.is(signingDir(), path.join(home, '.pear'))
  if (isLinux) t.is(platformDir('/h'), '/h/.config/pear')
  if (isMac) t.is(platformDir('/h'), '/h/Library/Application Support/pear')
})

test('encryption tool', function (t) {
  t.is(encryption.fromFlags({}), null)
  t.is(encryption.fromFlags({ age: true }), 'age')
  t.is(encryption.fromFlags({ gpg: true }), 'gpg')
  t.exception(() => encryption.fromFlags({ age: true, gpg: true }), /not both/)
  t.exception(() => encryption.check('rot13'), /Unknown encryption tool/)
  t.exception(() => encryption.check('constructor'), /Unknown encryption tool/)
  t.execution(() => encryption.check(null))
})

test('cleanup runs newest first, once, and past errors', function (t) {
  const cleanup = require('../lib/cleanup')
  const ran = []
  cleanup.add(() => ran.push(1))
  const settled = cleanup.add(() => ran.push('settled'))
  cleanup.add(() => {
    throw new Error('ignored')
  })
  cleanup.add(() => ran.push(2))
  settled()
  cleanup.run()
  cleanup.run()
  t.alike(ran, [2, 1])
})

test('sync is strict for files only', async function (t) {
  const dir = await t.tmp()
  const file = path.join(dir, 'file')
  fs.writeFileSync(file, '')
  const { fsyncSync } = fs
  t.teardown(() => (fs.fsyncSync = fsyncSync))
  fs.fsyncSync = () => {
    throw new Error('injected')
  }

  t.exception(() => files.sync(file), /injected/)
  t.execution(() => files.sync(dir))
})
