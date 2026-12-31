'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const { exists, walk, sync } = require('./files')
const { ERR_INVALID_INPUT } = require('./errors')

/* Puts prepared data in place: all of it, or nothing. Several renames cannot be one atomic step,
  so what is about to happen is first written to a journal beside the platform directory.

  - Before the journal is there, nothing has changed
  - An error undoes what was done
  - When the process or the machine dies, the journal stays, and resume() finishes the work. All
    of the new data was on disk before the journal was

  A plan is { platform, signing, staging, aside, names, keys, result }: names are paths below
  platform, and keys are file names below signing. Their new contents are in staging, and what they
  replace goes to aside. Everything is synchronous, so that no signal comes in between. */

function journalOf(platform) {
  return platform + '.restore.json'
}

function isInterrupted(platform) {
  return exists(journalOf(platform))
}

function swap(plan) {
  const journal = journalOf(plan.platform)
  for (const { file, type } of walk(plan.staging)) if (type !== 'other') sync(file)
  sync(plan.staging)

  const draft = path.join(plan.staging, 'journal.json')
  fs.writeFileSync(draft, JSON.stringify(plan), { mode: 0o600 })
  sync(draft)

  const undo = []
  try {
    fs.renameSync(draft, journal)
    undo.push(() => fs.rmSync(journal))
    sync(path.dirname(journal))
    apply(plan, undo)
  } catch (err) {
    try {
      for (const fn of undo.reverse()) fn()
    } catch {
      err.message += '. Not everything could be put back. Run restore again to finish it instead'
      throw err
    }

    // everything is back, so this holds only copies and empty directories
    fs.rmSync(plan.aside, { recursive: true, force: true })
    if (err.code === 'EXDEV') throw ERR_INVALID_INPUT(`${plan.platform} spans several disks`)
    throw err
  }

  return settle(plan)
}

// Finishes what an earlier process started
function resume(platform) {
  const plan = JSON.parse(fs.readFileSync(journalOf(platform), 'utf8'))
  apply(plan, [])
  return settle(plan)
}

// Can start from any point that an earlier run got to
function apply({ platform, signing, staging, aside, names, keys }, undo) {
  const move = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
    fs.renameSync(from, to)
    undo.push(() => fs.renameSync(to, from))
  }

  for (const name of names) {
    const parts = name.split('/')
    const staged = path.join(staging, 'platform', ...parts)
    const target = path.join(platform, ...parts)
    if (!exists(staged)) continue // already in place

    if (exists(target)) move(target, unused(path.join(aside, 'platform', ...parts)))
    move(staged, target)
  }

  if (keys.length > 0 && !exists(signing)) {
    fs.mkdirSync(signing, { recursive: true, mode: 0o700 })
    undo.push(() => fs.rmdirSync(signing))
  }

  // the signing directory can be on another disk, so these are copied
  for (const name of keys) {
    const target = path.join(signing, name)
    const staged = path.join(staging, 'signing', name)
    if (!exists(staged)) continue // staging is only removed when everything is in place

    const content = fs.readFileSync(staged)

    if (exists(target)) {
      const old = fs.readFileSync(target)
      if (b4a.equals(old, content)) continue // already in place

      const { mode } = fs.statSync(target)
      const copy = unused(path.join(aside, 'signing', name))
      fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 })
      replace(copy, old, 0o600)
      undo.push(() => replace(target, old, mode & 0o777))
    } else {
      undo.push(() => fs.rmSync(target, { force: true }))
    }

    replace(target, content, 0o600)
  }
}

function settle({ platform, signing, staging, aside, names, keys, result }) {
  const dirs = new Set([path.dirname(platform), aside])
  for (const name of names) {
    dirs.add(path.dirname(path.join(platform, name)))
    dirs.add(path.dirname(path.join(aside, 'platform', name)))
  }

  if (keys.length > 0) dirs.add(signing).add(path.join(aside, 'signing'))
  for (const dir of dirs) if (exists(dir)) sync(dir)

  // the journal goes last
  fs.rmSync(staging, { recursive: true, force: true })
  fs.rmSync(journalOf(platform))
  sync(path.dirname(platform))

  return { ...result, backup: exists(aside) ? aside : null }
}

// never leaves half of the content at file
function replace(file, content, mode) {
  const draft = path.join(path.dirname(file), `.${path.basename(file)}.restore`)
  try {
    fs.writeFileSync(draft, content, { mode })
    fs.chmodSync(draft, mode)
    sync(draft)
    fs.renameSync(draft, file)
  } catch (err) {
    fs.rmSync(draft, { force: true })
    throw err
  }
}

function unused(file) {
  let result = file
  for (let i = 1; exists(result); i++) result = `${file}.${i}`
  return result
}

module.exports = { swap, resume, isInterrupted }
