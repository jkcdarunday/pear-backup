'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { spawn, spawnSync } = require('bare-subprocess')
const { create } = require('..')
const { createHome, emptyHome, readLink, snapshot, siblings } = require('./helper')

const BIN = path.join(__dirname, '..', 'bin.js')

function start(home, tmp, args, PATH = os.getEnv('PATH')) {
  const child = spawn(os.execPath(), [BIN, ...args], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { HOME: home, TMPDIR: tmp, PATH }
  })

  child.output = ''
  child.stdin.on('error', () => {})
  child.stderr.on('data', (data) => (child.output += data))
  child.done = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal || code)))
  return child
}

async function until(fn, child) {
  const end = Date.now() + 20000
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out: ${fn}\n${child?.output}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// an age that takes the backup and never finishes
async function stuck(t) {
  const dir = await t.tmp()
  const script = '#!/bin/sh\n[ "$1" = --version ] && exit 0\nexec sleep 30 2>&-\n'
  fs.writeFileSync(path.join(dir, 'age'), script, { mode: 0o755 })
  return dir + ':' + os.getEnv('PATH')
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${signal} leaves nothing behind`, { timeout: 60000 }, async function (t) {
    const source = await createHome(t)
    const file = path.join(source.home, 'a.tar')
    const before = snapshot(source.home)
    const tmp = await t.tmp()

    const creating = start(source.home, tmp, ['create', file, '--age'], await stuck(t))
    creating.stdout.resume()
    await until(() => fs.existsSync(file + '.partial'), creating)
    creating.kill(signal)
    t.is(await creating.done, signal)
    t.alike(snapshot(source.home), before)
    t.alike(fs.readdirSync(tmp), [])

    await create({ ...source, file })
    const target = await createHome(t)
    const data = snapshot(target.home)
    const restoring = start(target.home, tmp, ['restore', '-', '--force'])
    restoring.stdout.resume()
    restoring.stdin.write(fs.readFileSync(file).subarray(0, 300_000))
    await until(
      () => siblings(target.platform).some((name) => name.includes('.restore-')),
      restoring
    )
    restoring.kill(signal)
    t.is(await restoring.done, signal)
    t.alike(snapshot(target.home), data)
    t.alike(fs.readdirSync(tmp), [])
  })
}

test('works again after being killed', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  const tmp = await t.tmp()
  const creating = start(source.home, tmp, ['create', file, '--age'], await stuck(t))
  creating.stdout.resume()
  await until(() => fs.existsSync(file + '.partial'), creating)
  creating.kill('SIGKILL')
  await creating.done

  const again = start(source.home, tmp, ['create', file])
  again.stdout.resume()
  t.is(await again.done, 1)
  t.ok(again.output.includes('a.tar.partial already exists'), again.output)
  t.absent(again.output.includes('    at '), 'no stack trace')

  fs.unlinkSync(file + '.partial')
  await create({ ...source, file })
  const target = await emptyHome(t)
  const restoring = start(target.home, tmp, ['restore', '-'])
  restoring.stdout.resume()
  restoring.stdin.write(fs.readFileSync(file).subarray(0, 300_000))
  await until(() => {
    return fs.existsSync(path.dirname(target.platform)) && siblings(target.platform).length > 1
  })
  restoring.kill('SIGKILL')
  await restoring.done

  const retry = start(target.home, tmp, ['restore', file])
  retry.stdout.resume()
  t.is(await retry.done, 0, retry.output)
  const store = path.join(target.platform, 'corestores', 'platform-next')
  t.ok((await readLink(store, source.driveKey)).writable)
})

test('two at the same time do not mix', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')
  await create({ ...source, file })
  const target = await emptyHome(t)
  const tmp = await t.tmp()
  const content = fs.readFileSync(file)

  const first = start(target.home, tmp, ['restore', '-'])
  first.stdout.resume()
  first.stdin.write(content.subarray(0, 300_000))
  await until(() => {
    return fs.existsSync(path.dirname(target.platform)) && siblings(target.platform).length > 1
  })

  for (const args of [
    ['restore', file],
    ['restore', file, '--force'],
    ['create', path.join(target.home, 'b.tar')]
  ]) {
    const second = start(target.home, tmp, args)
    second.stdout.resume()
    t.is(await second.done, 1)
    t.ok(second.output.includes('is in use'), second.output)
  }

  first.stdin.end(content.subarray(300_000))
  t.is(await first.done, 0, first.output)
  t.alike(siblings(target.platform), ['pear'])
})

test('output that cannot be written is an error', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const before = snapshot(source.home)
  const bare = `"${os.execPath()}" "${BIN}"`
  const sh = (script) =>
    spawnSync('/bin/sh', ['-c', script], {
      cwd: source.home,
      env: { HOME: source.home, PATH: os.getEnv('PATH') }
    })

  // the reader goes away: must end, and not with success
  const closed = sh(`{ ${bare} create -; echo "status $?" >&2; } | head -c 10 >/dev/null`)
  t.ok(/status [1-9]/.test(closed.stderr.toString()), closed.stderr.toString())

  if (fs.existsSync('/dev/full')) {
    const full = sh(`${bare} create - > /dev/full`)
    t.not(full.status, 0)
    t.ok(full.stderr.toString().length > 0)
  }

  t.alike(snapshot(source.home), before)
})
