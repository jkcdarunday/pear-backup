'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const DeviceFile = require('device-file')
const b4a = require('b4a')
const { check } = require('../lib/encryption')
const lock = require('../lib/locks')
const dirs = require('../lib/dirs')
const cleanup = require('../lib/cleanup')
const { swap, resume, isInterrupted } = require('../lib/swap')
const { readArchive, readAll, extractEntry } = require('../lib/archive')
const { exportKeys, importKeys, links } = require('../lib/stores')
const { exists, isEmpty, copyTree } = require('../lib/files')
const { COMPONENTS, STDIO } = require('../lib/constants')
const {
  ERR_EXISTS,
  ERR_INVALID_INPUT,
  ERR_INVALID_BACKUP,
  ERR_INTERRUPTED
} = require('../lib/errors')

// What hypercore-storage expects in a store. Without a CORESTORE file it moves anything else
// into db/, see tmpFixStorage there.
const STORE_ENTRIES = new Set([
  'CORESTORE',
  'primary-key',
  'cores',
  'app-preferences',
  'cache',
  'preferences.json',
  'db',
  'clone',
  'core',
  'notifications'
])

module.exports = async function restore(opts) {
  const { encryption = null, keysOnly = false, merge = false } = opts
  const { force = false, dryRun = false } = opts
  check(encryption)
  if (merge && force) throw ERR_INVALID_INPUT('Use either --merge or --force, not both')

  const file = opts.file === STDIO ? STDIO : path.resolve(opts.file)
  const { platform: given, signing } = dirs(opts)
  const platform = exists(given) ? fs.realpathSync(given) : given

  const stamp = unusedStamp(platform)
  const staging = `${platform}.restore-${stamp}`
  const aside = `${platform}.bak-${stamp}`

  const ctx = {
    file,
    encryption,
    keysOnly,
    merge,
    force,
    dryRun,
    platform,
    signing,
    staging,
    aside
  }

  if (dryRun) {
    if (isInterrupted(platform)) {
      throw ERR_INTERRUPTED('An earlier restore was interrupted. Run restore again to finish it')
    }

    return run(ctx)
  }

  fs.mkdirSync(platform, { recursive: true })
  const release = lock(platform, COMPONENTS)

  // what the journal of an unfinished swap refers to has to stay
  const remove = () => {
    if (!isInterrupted(platform)) fs.rmSync(staging, { recursive: true, force: true })
  }
  const settled = cleanup.add(remove)

  try {
    // finish that first, and do nothing else: this may well be the same command again
    if (isInterrupted(platform)) return { ...resume(platform), resumed: true }

    removeStale(platform)
    fs.mkdirSync(staging, { mode: 0o700 })
    return await run(ctx)
  } finally {
    remove()
    settled()
    release()
  }
}

async function run(ctx) {
  const { file, platform, staging, dryRun, merge } = ctx
  const signed = new Map()
  let mode = null
  let replaced = []

  const { manifest, keys } = await readArchive(file, {
    encryption: ctx.encryption,
    onmanifest: (manifest) => {
      mode = ctx.keysOnly || manifest.mode === 'keys' ? 'keys' : 'full'

      if (merge && mode === 'full') {
        throw ERR_INVALID_INPUT('--merge only works with keys, add --keys-only')
      }

      if (mode === 'full') replaced = findConflicts(ctx, manifest.components)
    },
    onkeys: (keys) => {
      if (mode === 'full' || merge) return

      const names = keys.stores.map((store) => store.path)
      replaced = findConflicts(ctx, names)
    },
    onentry: async (name, header, contents) => {
      if (name.startsWith('signing/')) {
        signed.set(name.slice('signing/'.length), await readAll(contents))
      } else if (mode === 'full' && !dryRun) {
        await extractEntry(staging, name, header, contents)
      }
    }
  })

  const signingKeys = compareSigning(ctx, signed)
  const result = {
    file,
    mode,
    platform,
    dryRun,
    createdAt: manifest.createdAt,
    createdOn: manifest.platform,
    replaced,
    merged: [],
    backup: null,
    resumed: false,
    signingKeys,
    links: links(keys.stores)
  }

  if (dryRun) return result

  let names = []
  if (mode === 'full') {
    await prepareFull(ctx, manifest, keys)
    names = manifest.components
  } else {
    result.merged = await prepareKeys(ctx, keys)
    const changed = result.merged.filter(({ created, added }) => created || added > 0)
    names = changed.map(({ store }) => store)
  }

  // a store inside another one moves along with it
  names = names.filter((name) => !names.some((other) => name.startsWith(other + '/')))
  if (!merge) result.merged = []

  fs.mkdirSync(path.join(staging, 'signing'))
  for (const [name, content] of signed) {
    fs.writeFileSync(path.join(staging, 'signing', name), content, { mode: 0o600 })
  }

  return swap({
    platform,
    signing: ctx.signing,
    staging,
    aside: ctx.aside,
    names,
    keys: [...signingKeys.replaced, ...signingKeys.added],
    result
  })
}

function findConflicts({ platform, force }, names) {
  const conflicts = names.filter((name) => !isEmpty(path.join(platform, ...name.split('/'))))
  if (conflicts.length > 0 && !force) {
    throw ERR_EXISTS(
      `${platform} already has data: ${conflicts.join(', ')}. Use --force to move it aside`
    )
  }

  return conflicts
}

function compareSigning({ signing, merge, force }, signed) {
  const result = { added: [], same: [], kept: [], replaced: [], skipped: [] }
  if (signing === null) return { ...result, skipped: [...signed.keys()] }

  for (const [name, content] of signed) {
    const target = path.join(signing, name)
    if (exists(target) && !fs.existsSync(target)) throw ERR_EXISTS(`${target} is a broken link`)

    if (!exists(target)) result.added.push(name)
    else if (b4a.equals(fs.readFileSync(target), content)) result.same.push(name)
    else if (merge) result.kept.push(name)
    else result.replaced.push(name)
  }

  if (result.replaced.length > 0 && !force) {
    throw ERR_EXISTS(
      `${signing} has different signing keys with the same name: ${result.replaced.join(', ')}. ` +
        'Use --force to move them aside'
    )
  }

  return result
}

async function prepareFull({ staging }, manifest, keys) {
  const root = path.join(staging, 'platform')
  for (const component of manifest.components) {
    if (!exists(path.join(root, component))) {
      throw ERR_INVALID_BACKUP(`Backup is missing ${component}`)
    }
  }

  await replaceDeviceFiles(manifest.deviceFiles.map((name) => path.join(root, ...name.split('/'))))

  // the restored stores must open, and hold what they held when they were backed up
  for (const store of keys.stores) {
    const restored = await exportKeys(path.join(root, ...store.path.split('/')), store.layout)
    const same =
      restored.seed === store.seed &&
      restored.cores.length === store.cores.length &&
      restored.cores.every((core, i) => core.key === store.cores[i].key)
    if (!same) throw ERR_INVALID_BACKUP(`Restored store does not match: ${store.path}`)
  }
}

// Creates the stores. To merge, adds to copies of the existing ones, so these never change.
async function prepareKeys({ platform, staging, merge }, keys) {
  const merged = []
  for (const store of keys.stores) {
    const parts = store.path.split('/')
    const existing = path.join(platform, ...parts)
    const dir = path.join(staging, 'platform', ...parts)

    // a store inside another one was copied with it
    if (merge && exists(existing) && !exists(dir)) {
      await replaceDeviceFiles(copyTree(existing, dir))
    }

    const { created, added } = await importKeys(dir, store)
    merged.push({ store: store.path, created, added: added.length, total: store.cores.length })
  }

  return merged
}

// for stores that would otherwise have the files beside them moved
async function replaceDeviceFiles(files) {
  for (const file of files) {
    const dir = path.dirname(file)
    if (path.basename(file) !== 'CORESTORE' || !exists(dir)) continue
    if (fs.readdirSync(dir).every((base) => STORE_ENTRIES.has(base))) continue

    const device = new DeviceFile(file)
    await device.ready()
    await device.close()
  }
}

// What is left of restores that were killed before they changed anything. We hold the lock, so
// none of these is in use.
function removeStale(platform) {
  const dir = path.dirname(platform)
  const prefix = path.basename(platform) + '.restore-'
  for (const base of fs.readdirSync(dir)) {
    const stamp = base.startsWith(prefix) ? base.slice(prefix.length) : ''
    if (/^\d{8}-\d{6}(-\d+)?$/.test(stamp)) {
      fs.rmSync(path.join(dir, base), { recursive: true, force: true })
    }
  }
}

function unusedStamp(platform) {
  const now = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  let stamp = now

  for (
    let i = 1;
    exists(`${platform}.bak-${stamp}`) || exists(`${platform}.restore-${stamp}`);
    i++
  ) {
    stamp = `${now}-${i}`
  }

  return stamp
}
