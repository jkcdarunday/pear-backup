'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { spawnSync } = require('bare-subprocess')
const { create, restore } = require('..')
const { walk } = require('../lib/files')
const { MODES, complete, contents, existing, homes, readLink, run, siblings } = require('./helper')

for (const [mode, opts] of Object.entries(MODES)) {
  test(`restore survives being killed, ${mode}`, { timeout: 300000 }, async function (t) {
    const { source, file } = await homes(t)
    const crash = (target, n) => {
      const { platform, signing } = target
      const args = JSON.stringify({ platform, signing, file, ...opts })
      const { status, stderr } = spawnSync(os.execPath(), [
        path.join(__dirname, 'crash.js'),
        String(n),
        args
      ])
      if (status !== null) t.is(status, 0, stderr.toString())
      return status === null
    }

    let interrupted = 0
    for (let n = 0; ; n++) {
      const target = await existing(t)
      const before = [contents(target.platform), contents(target.signing)]
      const crashed = crash(target, n)
      const label = `killed at ${n}`

      if (crashed) {
        if (fs.existsSync(target.platform + '.restore.json')) {
          interrupted++
          const other = path.join(source.home, 'b.tar')
          t.is((await run(create({ ...target, file: other }))).error?.code, 'ERR_INTERRUPTED')
          t.absent(fs.existsSync(other))
          const dry = await run(restore({ ...target, file, ...opts, dryRun: true }))
          t.is(dry.error?.code, 'ERR_INTERRUPTED')

          const { final, error } = await run(restore({ ...target, file, ...opts }))
          t.absent(error, label)
          t.ok(final.resumed, label)
        } else if (siblings(target.platform).some((name) => name.startsWith('pear.restore-'))) {
          t.alike([contents(target.platform), contents(target.signing)], before, label)
          t.absent((await run(restore({ ...target, file, ...opts }))).error, label)
        }
      }

      await complete(t, mode, source, target, label)
      if (!crashed) break
    }

    t.ok(interrupted > 3, `finished ${interrupted} times`)

    // killed again and again, a little later each time
    const target = await existing(t)
    let n = 2
    while (crash(target, n)) n++
    await complete(t, mode, source, target, 'killed repeatedly')
  })
}

test('data written after an interrupted restore is kept', async function (t) {
  const { source, file } = await homes(t)
  const target = await existing(t)
  const args = JSON.stringify({ ...target, file, force: true })
  const store = path.join(target.platform, 'corestores')

  // stop at the point where the old stores are gone and the new ones not there yet
  let n = 0
  while (fs.existsSync(store) || !fs.existsSync(target.platform + '.restore.json')) {
    if (n > 60) return t.fail('never got there')
    fs.rmSync(target.platform + '.restore.json', { force: true })
    fs.rmSync(target.home, { recursive: true })
    spawnSync('cp', ['-R', source.home, target.home])
    spawnSync(os.execPath(), [path.join(__dirname, 'crash.js'), String(n++), args])
  }

  fs.mkdirSync(store)
  fs.writeFileSync(path.join(store, 'made-by-pear'), 'precious')
  const { final, error } = await run(restore({ ...target, file, force: true }))
  t.absent(error)
  const kept = [...walk(final.backup)].find(({ base }) => base === 'made-by-pear')
  t.is(fs.readFileSync(kept.file, 'utf8'), 'precious')
  t.ok((await readLink(target.store, source.driveKey)).writable)
})
