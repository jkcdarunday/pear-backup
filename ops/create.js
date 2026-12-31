'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const { check } = require('../lib/encryption')
const lock = require('../lib/locks')
const dirs = require('../lib/dirs')
const { ArchiveWriter } = require('../lib/archive')
const { isInterrupted } = require('../lib/swap')
const { findStores, exportKeys, links } = require('../lib/stores')
const { walk, exists, isDeviceFile, isExcluded, isEmpty } = require('../lib/files')
const {
  COMPONENTS,
  APP_COMPONENTS,
  RUNTIME,
  MANIFEST,
  KEYS,
  FORMAT,
  STDIO
} = require('../lib/constants')
const { ERR_NOT_FOUND, ERR_INVALID_INPUT, ERR_INTERRUPTED } = require('../lib/errors')

module.exports = async function create(opts) {
  check(opts.encryption || null)
  let { platform, signing } = dirs(opts)

  // a mistyped directory must not end in a backup that lacks what was asked for
  if (opts.platform && !hasState(platform)) throw ERR_NOT_FOUND(`No Pear data in ${platform}`)
  if (opts.signing && !exists(signing)) throw ERR_NOT_FOUND(`${signing} does not exist`)

  if (!exists(platform) && !exists(signing)) {
    throw ERR_NOT_FOUND(`Nothing to back up: ${platform} and ${signing} do not exist`)
  }

  if (exists(platform)) platform = fs.realpathSync(platform)

  const file = opts.file === STDIO ? STDIO : path.resolve(opts.file)
  if (file !== STDIO && isInside(platform, realParent(file))) {
    throw ERR_INVALID_INPUT('The backup cannot be written inside the Pear directory')
  }

  const skipped = []
  const components = findComponents(platform, opts.includeApps, skipped)

  // a dry run changes nothing, not even creating a missing pear.lock
  const release = !opts.dryRun && exists(platform) ? lock(platform, components) : () => {}

  try {
    if (isInterrupted(platform)) {
      throw ERR_INTERRUPTED('An earlier restore was interrupted. Run restore again to finish it')
    }

    return await backup({ ...opts, file, platform, signing, components, skipped })
  } finally {
    release()
  }
}

async function backup(opts) {
  const { file, encryption = null, keysOnly = false, dryRun = false } = opts
  const { platform, signing, components, skipped } = opts
  const mode = keysOnly ? 'keys' : 'full'

  const entries = signingEntries(signing, skipped)
  const signingKeys = entries.map((entry) => path.basename(entry.name))
  const deviceFiles = []
  const summary = []

  for (const component of keysOnly ? [] : components) {
    const found = componentEntries(platform, component, deviceFiles, skipped)
    const files = found.filter((entry) => entry.type === 'file')
    const bytes = files.reduce((sum, { stat }) => sum + stat.size, 0)
    summary.push({ component, files: files.length, bytes })
    for (const entry of found) entries.push(entry)
  }

  const result = {
    file,
    mode,
    platform,
    dryRun,
    encryption,
    components: summary,
    skipped,
    signingKeys
  }

  if (dryRun) return result

  const stores = []
  for (const store of findStores(platform, components)) {
    try {
      const keys = await exportKeys(path.join(platform, ...store.path.split('/')), store.layout)
      stores.push({ path: store.path, layout: store.layout, ...keys })
    } catch (err) {
      // A full backup still has the store's files. A keys-only backup would silently lack its
      // keys, which is only acceptable for the stores of individual apps.
      if (keysOnly && !APP_COMPONENTS.includes(store.component)) throw err

      skipped.push({ name: store.path, reason: 'unreadable-keys' })
    }
  }

  const writer = new ArchiveWriter(file, encryption)
  try {
    await writer.json(MANIFEST, {
      format: FORMAT,
      version: require('../package.json').version,
      createdAt: new Date().toISOString(),
      platform: Bare.platform,
      arch: Bare.arch,
      mode,
      components: keysOnly ? [] : components,
      summary,
      signingKeys,
      deviceFiles
    })

    await writer.json(KEYS, { stores })

    for (const { name, file, stat, type } of entries) {
      if (type === 'directory') await writer.directory(name, stat)
      else await writer.copy(name, file, stat)
    }

    return { ...result, links: links(stores), size: await writer.finish() }
  } catch (err) {
    throw await writer.abort(err)
  }
}

// what to back up from the platform directory, noting what is left out
function findComponents(platform, includeApps, skipped) {
  if (!exists(platform)) return []

  const components = []
  for (const base of fs.readdirSync(platform).sort()) {
    if (RUNTIME.includes(base)) continue

    const file = path.join(platform, base)
    if (!COMPONENTS.includes(base)) {
      skipped.push({ name: base, reason: 'unknown' })
    } else if (APP_COMPONENTS.includes(base) && !includeApps) {
      if (!isEmpty(file)) skipped.push({ name: base, reason: 'apps' })
    } else if (!fs.existsSync(file)) {
      throw ERR_NOT_FOUND(`${file} is a broken link`)
    } else {
      components.push(base)
    }
  }

  return components
}

function componentEntries(platform, component, deviceFiles, skipped) {
  // a component may itself be a link, for example to a larger disk
  const root = fs.realpathSync(path.join(platform, component))
  const stat = fs.statSync(root)
  const name = 'platform/' + component
  if (!stat.isDirectory()) return [{ name, file: root, stat, type: 'file' }]

  const entries = [{ name, file: root, stat, type: 'directory' }]
  for (const entry of walk(root)) {
    const relative = component + '/' + entry.name
    if (entry.type === 'other') {
      skipped.push({ name: relative, reason: 'not-a-file' })
      continue
    }

    if (isExcluded(entry)) {
      if (isDeviceFile(entry.file, entry.stat)) deviceFiles.push(relative)
      continue
    }

    entries.push({ ...entry, name: 'platform/' + relative })
  }

  return entries
}

function signingEntries(signing, skipped) {
  if (signing === null) {
    skipped.push({ name: 'signing keys', reason: 'signing-dir' })
    return []
  }

  if (!exists(signing)) return []

  const entries = []
  for (const base of fs.readdirSync(signing).sort()) {
    const file = path.join(signing, base)
    const stat = fs.existsSync(file) ? fs.statSync(file) : null

    if (stat === null || !stat.isFile()) {
      skipped.push({ name: file, reason: 'not-a-file' })
      continue
    }

    entries.push({ name: 'signing/' + base, file, stat, type: 'file' })
  }

  return entries
}

function hasState(platform) {
  return exists(platform) && fs.readdirSync(platform).some((base) => COMPONENTS.includes(base))
}

function isInside(dir, target) {
  const relative = path.relative(dir, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function realParent(file) {
  const dir = path.dirname(file)
  if (!exists(dir)) throw ERR_NOT_FOUND(`${dir} does not exist`)

  return fs.realpathSync(dir)
}
