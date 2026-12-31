'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const tar = require('tar-stream')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-native')
const { create, restore, inspect } = require('..')
const { ArchiveWriter, readArchive, readAll, extractEntry } = require('../lib/archive')
const { walk } = require('../lib/files')
const { createHome, emptyHome, run, siblings } = require('./helper')

const MANIFEST = {
  format: 1,
  version: '0.0.0',
  createdAt: '2026-01-01T00:00:00.000Z',
  platform: Bare.platform,
  arch: Bare.arch,
  mode: 'full',
  components: [],
  summary: [],
  signingKeys: [],
  deviceFiles: []
}

const PAIR = crypto.keyPair()
const CORE = {
  key: 'aa'.repeat(32),
  publicKey: b4a.toString(PAIR.publicKey, 'hex'),
  secretKey: b4a.toString(PAIR.secretKey, 'hex'),
  manifest: null
}
const STORE = { path: 'corestores/x', layout: 'nested', seed: 'dd'.repeat(32), cores: [CORE] }

function sha256(data) {
  const hash = b4a.alloc(sodium.crypto_hash_sha256_BYTES)
  sodium.crypto_hash_sha256(hash, data)
  return b4a.toString(hash, 'hex')
}

// Writes a tar with whatever is asked for, and checksums that are right for it, as an attacker
// would. An entry is [name, content, header]
async function forge(file, entries, { sums = true, after = [] } = {}) {
  const pack = tar.pack()
  const add = ([name, content = '', header]) => {
    const data = b4a.from(typeof content === 'object' ? JSON.stringify(content) : content)
    const body = header && header.type && header.type !== 'file' ? undefined : data
    pack.entry({ name, ...header }, body)
    return header && header.type ? '' : `${sha256(data)}  ${name}\n`
  }

  let text = ''
  for (const entry of entries) text += add(entry)
  if (sums) pack.entry({ name: 'SHA256SUMS' }, text)
  for (const entry of after) add(entry)
  pack.finalize()

  fs.writeFileSync(file, await readAll(pack))
}

const base = (manifest, keys) => [
  ['manifest.json', { ...MANIFEST, ...manifest }],
  ['keys.json', keys || { stores: [] }]
]

test('forged backups are refused, and change nothing', async function (t) {
  const file = path.join(await t.tmp(), 'forged.tar')
  const target = await emptyHome(t)
  const key = ['signing/default', 'secret']

  await forge(file, [...base(), key])
  t.absent((await run(inspect({ file }))).error, 'the forger can make a valid one')

  const refused = {
    'no manifest': [[], {}],
    'keys first': [[base()[1], base()[0]]],
    'no keys': [[base()[0], key]],
    'only a manifest': [[base()[0]]],
    'the same entry twice': [[...base(), key, key]],
    'a second manifest': [[...base(), base()[0]]],
    'something after the checksums': [base(), { after: [key] }],
    'no checksums': [[...base(), key], { sums: false }],
    'manifest is not JSON': [[['manifest.json', '{'], base()[1]]],
    'manifest is null': [[['manifest.json', 'null'], base()[1]]],
    'keys are not JSON': [[base()[0], ['keys.json', '{']]],
    'keys are null': [[base()[0], ['keys.json', 'null']]],
    'a newer format': [base({ format: 2 })],
    'an unknown mode': [base({ mode: 'other' })],
    'an unknown component': [base({ components: ['bin'] })],
    'components is no list': [base({ components: 'db' })],
    'device files is no list': [base({ deviceFiles: null })],
    'a device file outside': [base({ deviceFiles: ['../../CORESTORE'] })],
    'a component that is missing': [base({ components: ['db'] })],
    'an unknown top directory': [[...base(), ['other/file', 'x']]],
    'a top level file': [[...base(), ['file', 'x']]],
    'a runtime file': [[...base(), ['platform/bin/pear', 'x']]],
    'the platform directory itself': [[...base(), ['platform', '', { type: 'directory' }]]],
    'a NUL in a name': [base({ deviceFiles: ['db/a\0b'] })]
  }

  for (const type of ['symlink', 'link']) {
    refused[`a ${type}`] = [
      [...base(), ['platform/db', '', { type, linkname: '/etc/passwd' }]],
      { sums: true }
    ]
  }

  for (const type of ['fifo', 'character-device', 'block-device']) {
    refused[`a ${type}`] = [[...base(), ['platform/db', '', { type }]]]
  }

  const stores = {
    'stores is no list': null,
    'no path': [{ ...STORE, path: undefined }],
    'a path that is a list': [{ ...STORE, path: ['corestores/x'] }],
    'a path outside': [{ ...STORE, path: 'corestores/../../../evil' }],
    'a path in no component': [{ ...STORE, path: 'bin/x' }],
    'an unknown layout': [{ ...STORE, layout: 'other' }],
    'a short seed': [{ ...STORE, seed: 'dd' }],
    'no seed': [{ ...STORE, seed: undefined }],
    'a seed that is not hex': [{ ...STORE, seed: 'zz'.repeat(32) }],
    'no cores': [{ ...STORE, cores: undefined }],
    'a core that is null': [{ ...STORE, cores: [null] }],
    'a short key': [{ ...STORE, cores: [{ ...CORE, key: 'aa' }] }],
    'a short public key': [{ ...STORE, cores: [{ ...CORE, publicKey: 'aa' }] }],
    'a short secret key': [{ ...STORE, cores: [{ ...CORE, secretKey: 'aa'.repeat(32) }] }],
    'a secret key of another public key': [
      { ...STORE, cores: [{ ...CORE, publicKey: 'bb'.repeat(32) }] }
    ],
    'a manifest that is not hex': [{ ...STORE, cores: [{ ...CORE, manifest: 'zz' }] }],
    'a manifest that does not decode': [{ ...STORE, cores: [{ ...CORE, manifest: 'ff' }] }],
    'the same store twice': [STORE, STORE]
  }

  for (const [label, value] of Object.entries(stores)) {
    refused[label] = [base({ mode: 'keys' }, { stores: value })]
  }

  for (const [label, [entries, opts]] of Object.entries(refused)) {
    await forge(file, entries, opts)

    for (const force of [false, true]) {
      const { error } = await run(restore({ ...target, file, force }))
      t.is(error?.code, 'ERR_INVALID_BACKUP', label)
      const { message } = error || {}
      t.absent(/iterable|Cannot read|not a function/.test(message), message)
      if (label === 'keys first') t.ok(/no manifest/.test(message), message)
      if (label === 'no keys') t.ok(/no keys/.test(message), message)
    }

    t.alike(fs.readdirSync(target.platform), ['pear.lock'], label)
    t.alike(siblings(target.platform), ['pear'], label)
    t.absent(fs.existsSync(target.signing), label)
  }
})

test('odd backups that are accepted', async function (t) {
  const dir = await t.tmp()
  const file = path.join(dir, 'odd.tar')
  const names = ['db/gone/CORESTORE', 'db/other']
  const entries = base({ components: ['db'], deviceFiles: names })
  await forge(file, [...entries, ['platform/db/file', 'x'], ['platform/db/a/b', 'x']])
  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)
  t.alike(
    fs.readdirSync(path.join(target.platform, 'db')).sort(),
    ['a', 'file'],
    'no device files made'
  )
  t.is(fs.statSync(path.join(target.platform, 'db', 'a')).mode & 0o777, 0o700, 'not in the backup')

  // JSON of any size would have to fit in memory
  const json = JSON.stringify(MANIFEST)
  const large = json + ' '.repeat(64 * 1024 * 1024 + 1 - json.length)
  await forge(file, [['manifest.json', large], base()[1]])
  t.is((await run(inspect({ file }))).error?.code, 'ERR_INVALID_BACKUP')
  await forge(file, [['manifest.json', large.slice(0, -1)], base()[1]])
  t.absent((await run(inspect({ file }))).error)
})

test('a store that differs from its keys is refused', async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'full.tar')
  await run(create({ ...source, file }))
  const target = await emptyHome(t)

  const change = {
    seed: (store) => (store.seed = 'dd'.repeat(32)),
    'missing core': (store) => store.cores.pop(),
    'another core': (store) => (store.cores[0].key = 'aa'.repeat(32))
  }

  for (const [label, fn] of Object.entries(change)) {
    const entries = []
    const forged = path.join(source.home, 'forged.tar')
    const extract = tar.extract()
    extract.end(fs.readFileSync(file))

    for await (const entry of extract) {
      const { name, type } = entry.header
      let data = await readAll(entry)
      if (name === 'SHA256SUMS') continue

      if (name === 'keys.json') {
        const keys = JSON.parse(b4a.toString(data))
        fn(keys.stores.find((store) => store.path.endsWith('platform-next')))
        data = b4a.from(JSON.stringify(keys))
      }

      entries.push({ name, type, data })
    }

    const pack = tar.pack()
    let sums = ''
    for (const { name, type, data } of entries) {
      if (type === 'directory') pack.entry({ name, type })
      else pack.entry({ name }, data)
      if (type === 'file') sums += `${sha256(data)}  ${name}\n`
    }

    pack.entry({ name: 'SHA256SUMS' }, sums)
    pack.finalize()
    fs.writeFileSync(forged, await readAll(pack))

    const { error } = await run(restore({ ...target, file: forged }))
    t.is(error?.code, 'ERR_INVALID_BACKUP', label)
    t.alike(fs.readdirSync(target.platform), ['pear.lock'], label)
  }
})

// everything readArchive gives out, as one hash
async function digest(file) {
  const parts = []
  const { manifest, keys } = await readArchive(file, {
    onentry: async (name, { type, mode, mtime }, contents) => {
      parts.push([name, type, mode, mtime.getTime(), sha256(await readAll(contents))])
    }
  })

  return sha256(b4a.from(JSON.stringify([manifest, keys, parts])))
}

test('damage anywhere is found, or makes no difference', { timeout: 120000 }, async function (t) {
  const dir = await t.tmp()
  const file = path.join(dir, 'a.tar')
  const source = path.join(dir, 'source')
  fs.writeFileSync(source, crypto.randomBytes(3000))

  const writer = new ArchiveWriter(file)
  await writer.json('manifest.json', MANIFEST)
  await writer.json('keys.json', { stores: [STORE] })
  await writer.directory('platform/db', fs.statSync(dir))
  await writer.copy('platform/db/file', source, fs.statSync(source))
  await writer.finish()

  const content = fs.readFileSync(file)
  const original = await digest(file)
  const damaged = path.join(dir, 'damaged.tar')
  let found = 0
  let harmless = 0
  let wrong = 0

  const attempt = async (data) => {
    fs.writeFileSync(damaged, data)
    try {
      if ((await digest(damaged)) === original) harmless++
      else wrong++
    } catch (err) {
      if (err.code === 'ERR_INVALID_BACKUP') found++
      else wrong++
    }
  }

  for (let i = 0; i < content.byteLength; i += 5) {
    const flipped = b4a.from(content)
    flipped[i] ^= 1 << (i % 8)
    await attempt(flipped)
  }

  t.is(wrong, 0, 'no flipped bit goes unnoticed')
  t.ok(found > harmless / 2, `${found} found, ${harmless} in padding`)

  found = harmless = 0
  const end = content.lastIndexOf('platform/db/file\n') + 'platform/db/file\n'.length
  for (let i = 0; i < end; i += 61) await attempt(content.subarray(0, i))
  await attempt(content.subarray(0, end - 1))

  t.is(wrong + harmless, 0, 'no missing end goes unnoticed')
})

test('contents, names, modes and times survive', async function (t) {
  const source = await createHome(t)
  const dir = path.join(source.platform, 'applings')
  const deep = path.join(dir, ...Array(6).fill('d'.repeat(60)))
  fs.mkdirSync(deep, { recursive: true })
  fs.mkdirSync(path.join(dir, 'empty'))
  fs.mkdirSync(path.join(dir, 'private'), { mode: 0o700 })

  const files = {
    nothing: b4a.alloc(0),
    one: b4a.from('1'),
    block: crypto.randomBytes(512),
    buffer: crypto.randomBytes(256 * 1024),
    'buffer+1': crypto.randomBytes(256 * 1024 + 1),
    large: crypto.randomBytes(5_000_000),
    'naïve 名前 🍐.txt': b4a.from('unicode'),
    'spaces and "quotes" \\ $HOME': b4a.from('odd'),
    '..almost': b4a.from('dots'),
    ['n'.repeat(250)]: b4a.from('long')
  }

  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), data)
    fs.utimesSync(path.join(dir, name), 1_600_000_000, 1_600_000_000)
  }

  fs.writeFileSync(path.join(deep, 'file'), 'deep')
  fs.chmodSync(path.join(dir, 'one'), 0o755)
  fs.chmodSync(path.join(dir, 'block'), 0o400)

  const file = path.join(source.home, 'full.tar')
  t.absent((await run(create({ ...source, file }))).error)
  const target = await emptyHome(t)
  t.absent((await run(restore({ ...target, file }))).error)

  const restored = path.join(target.platform, 'applings')
  for (const [name, data] of Object.entries(files)) {
    t.ok(b4a.equals(fs.readFileSync(path.join(restored, name)), data), name.slice(0, 40))
    t.is(fs.statSync(path.join(restored, name)).mtime.getTime(), 1_600_000_000_000)
  }

  t.is(fs.statSync(path.join(restored, 'private')).mode & 0o777, 0o700)
  t.is(fs.statSync(path.join(restored, 'one')).mode & 0o777, 0o755)
  t.is(fs.statSync(path.join(restored, 'block')).mode & 0o777, 0o600, 'owner can always write')
  t.alike(fs.readdirSync(path.join(restored, 'empty')), [])
  t.alike(
    [...walk(restored)].map(({ name }) => name),
    [...walk(dir)].map(({ name }) => name)
  )
})

test('a file that changes while it is copied is refused', async function (t) {
  const dir = await t.tmp()
  const source = path.join(dir, 'source')

  const changes = {
    grows: () => fs.appendFileSync(source, 'more'),
    shrinks: () => fs.truncateSync(source, 10),
    'grows without a new time': () => {
      const { mtime } = fs.statSync(source)
      fs.appendFileSync(source, 'more')
      fs.utimesSync(source, mtime, mtime)
    },
    'is rewritten': () => {
      fs.writeFileSync(source, b4a.alloc(1000, 'y'))
      fs.utimesSync(source, 1, 1)
    }
  }

  for (const [label, change] of Object.entries(changes)) {
    fs.writeFileSync(source, b4a.alloc(1000, 'x'))
    const stat = fs.statSync(source)
    const file = path.join(dir, 'a.tar')
    const writer = new ArchiveWriter(file)
    change()

    const { error } = await run(writer.copy('platform/db', source, stat))
    t.is(error?.code, 'ERR_CHANGED', label)
    t.is((await writer.abort(error)).code, 'ERR_CHANGED')
    t.alike(fs.readdirSync(dir), ['source'], 'nothing left')
  }
})

test('a backup that appears meanwhile is not overwritten', async function (t) {
  const dir = await t.tmp()
  const file = path.join(dir, 'a.tar')
  const writer = new ArchiveWriter(file)
  await writer.json('manifest.json', MANIFEST)
  fs.writeFileSync(file, 'precious')

  const { error } = await run(writer.finish())
  t.is(error?.code, 'ERR_EXISTS')
  await writer.abort(error)
  t.is(fs.readFileSync(file, 'utf8'), 'precious')
  t.alike(fs.readdirSync(dir), ['a.tar'])
})

test('extracting never writes over or through something', async function (t) {
  const dir = await t.tmp()
  const outside = path.join(await t.tmp(), 'outside')
  fs.writeFileSync(outside, 'precious')
  fs.symlinkSync(outside, path.join(dir, 'link'))
  fs.writeFileSync(path.join(dir, 'file'), 'first')
  const header = { type: 'file', mode: 0o644, mtime: new Date() }

  for (const name of ['link', 'file']) {
    t.is((await run(extractEntry(dir, name, header, [b4a.from('evil')]))).error?.code, 'EEXIST')
  }

  t.is(fs.readFileSync(outside, 'utf8'), 'precious')
  t.is(fs.readFileSync(path.join(dir, 'file'), 'utf8'), 'first')
})

// Runs fn with writes that take a while, and tells how much was read but not yet written
async function slowly(fn, onwrite = () => null) {
  const { read, write } = fs
  let pending = 0
  let most = 0
  let total = 0

  fs.read = (fd, buffer, offset, length, position, cb) =>
    read(fd, buffer, offset, length, position, (err, n) => {
      if (!err) {
        pending += n
        total += n
        most = Math.max(most, pending)
      }
      cb(err, n)
    })

  fs.write = (fd, buffer, offset, length, position, cb) =>
    setTimeout(() => {
      const err = onwrite()
      if (err) return cb(err)
      write(fd, buffer, offset, length, position, (err, n) => {
        if (!err) pending -= n
        cb(err, n)
      })
    }, 1)

  try {
    await fn()
  } finally {
    Object.assign(fs, { read, write })
  }

  return { most, total }
}

test('a slow disk does not fill the memory', { timeout: 60000 }, async function (t) {
  const dir = await t.tmp()
  const large = path.join(dir, 'large')
  const small = path.join(dir, 'small')
  fs.writeFileSync(large, b4a.alloc(40_000_000, 'x'))
  fs.writeFileSync(small, b4a.alloc(200_000, 'x'))

  const writer = new ArchiveWriter(path.join(dir, 'a.tar'))
  const one = await slowly(() => writer.copy('platform/db/large', large, fs.statSync(large)))
  t.ok(one.most < 5_000_000, `${one.most} bytes, one large file`)

  const stat = fs.statSync(small)
  const many = await slowly(async () => {
    for (let i = 0; i < 150; i++) await writer.copy(`platform/db/${i}`, small, stat)
  })
  t.ok(many.most < 5_000_000, `${many.most} bytes, many files`)
  await writer.finish()

  // each fits in a buffer, so only waiting for the whole file holds these back
  const tiny = path.join(dir, 'tiny')
  fs.writeFileSync(tiny, b4a.alloc(8000, 'x'))
  const another = new ArchiveWriter(path.join(dir, 'b.tar'))
  const most = await slowly(async () => {
    for (let i = 0; i < 1000; i++) {
      await another.copy(`platform/db/${i}`, tiny, fs.statSync(tiny))
    }
  })
  t.ok(most.most < 1_000_000, `${most.most} bytes, many tiny files`)
  await another.finish()
})

test('a full disk is reported as that, at once', { timeout: 60000 }, async function (t) {
  const dir = await t.tmp()
  const large = path.join(dir, 'large')
  fs.writeFileSync(large, b4a.alloc(40_000_000, 'x'))
  const writer = new ArchiveWriter(path.join(dir, 'a.tar'))
  const full = Object.assign(new Error('no space left'), { code: 'ENOSPC' })
  let writes = 0

  let error = null
  const { total } = await slowly(
    async () => {
      error = (await run(writer.copy('platform/db/large', large, fs.statSync(large)))).error
      error = await writer.abort(error)
    },
    () => (++writes > 5 ? full : null)
  )

  t.is(error?.code, 'ENOSPC')
  t.ok(total < 10_000_000, `${total} bytes read`)
  t.alike(fs.readdirSync(dir), ['large'])
})

test('a file that ends early is a changed file', async function (t) {
  const dir = await t.tmp()
  const source = path.join(dir, 'source')
  fs.writeFileSync(source, 'content')
  const writer = new ArchiveWriter(path.join(dir, 'a.tar'))
  const { read } = fs
  fs.read = (...args) => args.pop()(null, 0)
  const { error } = await run(writer.copy('platform/db', source, fs.statSync(source)))
  fs.read = read
  t.is(error?.code, 'ERR_CHANGED')
  await writer.abort(error)
})

test('a finished backup is on disk, and stays', async function (t) {
  const dir = fs.realpathSync(await t.tmp())
  const file = path.join(dir, 'a.tar')
  const { openSync, fsyncSync, renameSync } = fs
  const opened = new Map()
  const events = []
  fs.openSync = (file, ...args) => {
    const fd = openSync(file, ...args)
    opened.set(fd, file)
    return fd
  }
  fs.fsyncSync = (fd) => {
    events.push(opened.get(fd))
    fsyncSync(fd)
  }
  fs.renameSync = (from, to) => {
    events.push('rename')
    renameSync(from, to)
  }

  const writer = new ArchiveWriter(file)
  await writer.json('manifest.json', MANIFEST)
  await writer.finish()
  Object.assign(fs, { openSync, fsyncSync, renameSync })
  t.alike(events, [file + '.partial', 'rename', dir])

  const reason = new Error('something after it')
  t.is(await writer.abort(reason), reason)
  t.ok(fs.existsSync(file))
  t.exception(() => new ArchiveWriter(file), /already exists/, 'at once')
})
