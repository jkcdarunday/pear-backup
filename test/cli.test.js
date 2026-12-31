'use strict'
const test = require('brittle')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { spawnSync } = require('bare-subprocess')
const { isMac } = require('which-runtime')
const { create } = require('..')
const { ArchiveWriter } = require('../lib/archive')
const { platformDir } = require('../lib/constants')
const { createHome, emptyHome, openStore, readLink, snapshot } = require('./helper')

const BIN = path.join(__dirname, '..', 'bin.js')

function cli(home, ...args) {
  return cliWith(os.getEnv('PATH'), home, ...args)
}

function cliWith(PATH, home, ...args) {
  const { status, stdout, stderr } = spawnSync(os.execPath(), [BIN, ...args], {
    cwd: home,
    env: { HOME: home, PATH }
  })

  return { status, stdout: stdout.toString(), stderr: stderr.toString() }
}

// to run a command in a terminal, with its exit code
function scriptArgs(command) {
  return isMac ? ['-q', '/dev/null', '/bin/sh', '-c', command] : ['-qec', command, '/dev/null']
}

test('cli create, inspect and restore', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')

  const created = cli(source.home, 'create', file)
  t.is(created.status, 0, created.stderr)
  t.ok(created.stdout.includes('Skipped app-storage'))
  t.ok(created.stdout.includes('Not encrypted'))

  const inspected = cli(source.home, 'inspect', file, '--json')
  t.is(inspected.status, 0, inspected.stderr)
  t.is(JSON.parse(inspected.stdout).links.length, 1)

  const target = await emptyHome(t)
  const restored = cli(target.home, 'restore', file)
  t.is(restored.status, 0, restored.stderr)
  t.ok(restored.stdout.includes('Before you stage'))
  const store = path.join(target.platform, 'corestores', 'platform-next')
  t.alike((await readLink(store, source.driveKey)).identity, source.identity)

  const again = cli(target.home, 'restore', file, '--json')
  t.is(again.status, 1)
  t.is(JSON.parse(again.stdout).error.code, 'ERR_EXISTS')
})

test('cli merges', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'keys.tar')
  t.is(cli(source.home, 'create', file, '--keys-only').status, 0)

  const target = await createHome(t)
  const merged = cli(target.home, 'restore', file, '--keys-only', '--merge')
  t.is(merged.status, 0, merged.stderr)
  t.ok(merged.stdout.includes('2 of 2 keys added'), merged.stdout)
  t.ok(merged.stdout.includes('Previous data moved to'))
})

test('cli directory overrides', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const other = await createHome(t) // the installation that must not be touched
  const before = snapshot(other.home)
  const work = fs.realpathSync(await t.tmp())
  const file = path.join(work, 'a.tar')
  const from = ['--platform-dir', source.platform]
  const list = (stdout) => JSON.parse(stdout).signingKeys

  const partial = cli(other.home, 'create', path.join(work, 'b.tar'), ...from)
  t.is(partial.status, 0, partial.stderr)
  t.ok(partial.stdout.includes('Skipped signing keys'))
  const inspected = cli(other.home, 'inspect', path.join(work, 'b.tar'), '--json')
  t.alike(list(inspected.stdout), [])

  const created = cli(other.home, ...['create', file, ...from, '--signing-dir', source.signing])
  t.is(created.status, 0, created.stderr)
  t.absent(created.stdout.includes('Skipped signing keys'))

  const first = path.join(work, 'first', 'pear')
  const skipped = cli(other.home, 'restore', file, '--platform-dir', first)
  t.is(skipped.status, 0, skipped.stderr)
  t.ok(skipped.stdout.includes('Skipped signing keys default, default.public'))
  const store = path.join(first, 'corestores', 'platform-next')
  t.alike((await readLink(store, source.driveKey)).identity, source.identity)

  const second = path.join(work, 'second', 'pear')
  const signing = path.join(work, 'nested', 'signing')

  const full = cli(
    other.home,
    ...['restore', file, '--platform-dir', second, '--signing-dir', signing]
  )

  t.is(full.status, 0, full.stderr)
  t.is(fs.readFileSync(path.join(signing, 'default'), 'utf8'), 'encrypted secret')

  t.alike(snapshot(other.home), before, 'default directories untouched')
})

test('cli rejects bad directories', { timeout: 60000 }, async function (t) {
  const { home, platform } = await createHome(t)
  const file = path.join(home, 'a.tar')

  const fails = (code, ...args) => {
    const { status, stdout } = cli(home, 'create', file, '--json', ...args)
    t.is(status, 1, args.join(' '))
    t.is(JSON.parse(stdout).error.code, code)
    t.absent(fs.existsSync(file))
  }

  fails('ERR_NOT_FOUND', '--platform-dir', path.join(home, 'missing'))
  fails('ERR_NOT_FOUND', '--platform-dir', home)
  fails('ERR_NOT_FOUND', '--signing-dir', path.join(home, 'missing'))
  fails('ERR_INVALID_INPUT', '--platform-dir', path.join(platform, 'pear.log'))

  const empty = cli(home, 'create', file, '--platform-dir', '')
  t.is(empty.status, 1)
  t.ok(empty.stderr.includes('platform-dir'), empty.stderr)
  t.absent(fs.existsSync(file))
  await t.exception(create({ file, platform: '' }), /must not be empty/)
})

// Stand-ins with the interface of age and gpg. SCRAMBLE changes every byte that matters to tar.
async function tools(t, decryptExit = 0, encryptExit = 0) {
  const dir = await t.tmp()
  for (const [name, flag] of [
    ['age', '-p'],
    ['gpg', '-c']
  ]) {
    const script = `#!/bin/sh
export LC_ALL=C
case "$1" in
  --version) exit 0 ;;
  ${flag}) [ ${encryptExit} = 0 ] || exit ${encryptExit}; exec tr '\\000-\\377' '\\200-\\377\\000-\\177' ;;
  -d) cat "\${2:--}" | tr '\\000-\\377' '\\200-\\377\\000-\\177'; exit ${decryptExit} ;;
  *) exit 9 ;;
esac
`
    fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 })
  }

  return dir + ':' + os.getEnv('PATH')
}

test('cli encrypts through age or gpg', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const PATH = await tools(t)

  for (const tool of ['age', 'gpg']) {
    const file = path.join(source.home, 'a.tar.' + tool)
    const flag = '--' + tool
    const created = cliWith(PATH, source.home, 'create', file, flag)
    t.is(created.status, 0, created.stderr)
    t.absent(created.stdout.includes('Not encrypted'))
    t.is(fs.statSync(file).mode & 0o777, 0o600)
    t.is(fs.readFileSync(file).indexOf('manifest.json'), -1, 'nothing in plain text')

    t.is(cliWith(PATH, source.home, 'inspect', file, flag).status, 0)
    const without = cliWith(PATH, source.home, 'inspect', file)
    t.is(without.status, 1)
    t.ok(without.stderr.includes('--age or --gpg'))

    const target = await emptyHome(t)
    const restored = cliWith(PATH, target.home, 'restore', file, flag)
    t.is(restored.status, 0, restored.stderr)
    const store = path.join(target.platform, 'corestores', 'platform-next')
    t.ok((await readLink(store, source.driveKey)).writable)
  }

  const named = cliWith(PATH, source.home, 'create', '--age')
  t.is(named.status, 0, named.stderr)
  t.ok(fs.readdirSync(source.home).some((name) => /^pear-.*\.tar\.age$/.test(name)))
})

test('cli encryption failures', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar.age')
  const before = fs.readdirSync(source.home)
  const code = ({ status, stdout }) => (status === 1 ? JSON.parse(stdout).error.code : status)

  const missing = cliWith(await t.tmp(), source.home, 'create', file, '--age', '--json')
  t.is(code(missing), 'ERR_NOT_FOUND')
  const plain = path.join(await t.tmp(), 'plain.tar')
  t.is(cli(source.home, 'create', plain).status, 0)
  for (const command of ['inspect', 'restore']) {
    const without = cliWith(await t.tmp(), source.home, command, plain, '--age', '--json')
    t.is(code(without), 'ERR_NOT_FOUND', command)
  }

  const both = cli(source.home, 'create', file, '--age', '--gpg', '--json')
  t.is(code(both), 'ERR_INVALID_INPUT')
  const failing = cliWith(await tools(t, 0, 3), source.home, 'create', file, '--age', '--json')
  t.is(code(failing), 'ERR_ENCRYPTION')
  t.alike(fs.readdirSync(source.home), before, 'nothing left behind')

  t.is(cliWith(await tools(t), source.home, 'create', file, '--age').status, 0)
  const target = await emptyHome(t)

  // all contents arrive, and then the tool says they are not to be trusted
  const distrusted = await tools(t, 2)
  const restored = cliWith(distrusted, target.home, 'restore', file, '--age', '--json')
  t.is(code(restored), 'ERR_ENCRYPTION')
  t.alike(fs.readdirSync(target.platform), ['pear.lock'], 'nothing restored')
})

test('cli pipes through stdin and stdout', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const PATH = await tools(t)
  const bare = `"${os.execPath()}" "${BIN}"`

  const sh = (home, script) => {
    const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', script], {
      cwd: source.home,
      env: { HOME: home, PATH }
    })

    return { status, stdout: stdout.toString(), stderr: stderr.toString() }
  }

  const created = sh(source.home, `${bare} create - > a.tar`)
  t.is(created.status, 0, created.stderr)
  t.ok(created.stderr.includes('Written to stdout'))
  t.is(spawnSync('tar', ['-tf', path.join(source.home, 'a.tar')]).status, 0, 'only the tar')
  t.is(sh(source.home, `${bare} inspect - < a.tar`).status, 0)

  const target = await emptyHome(t)
  const restored = sh(target.home, `cat a.tar | ${bare} restore -`)
  t.is(restored.status, 0, restored.stderr)
  const store = path.join(target.platform, 'corestores', 'platform-next')
  t.ok((await readLink(store, source.driveKey)).writable)

  const tool = sh(source.home, `${bare} create - --age | ${bare} inspect - --age --json`)
  t.is(tool.status, 0, tool.stderr)
  t.is(JSON.parse(tool.stdout).links.length, 1)

  const other = await emptyHome(t)
  const cut = sh(other.home, `head -c 100000 a.tar | ${bare} restore - --json`)
  t.is(cut.status, 1)
  t.is(JSON.parse(cut.stdout).error.code, 'ERR_INVALID_BACKUP')
  t.alike(fs.readdirSync(other.platform), ['pear.lock'])

  const broken = sh(source.home, `{ ${bare} create - --json; echo "exit $?" >&2; } | true`)
  t.ok(broken.stderr.includes('exit 1'), broken.stderr)
  t.absent(fs.existsSync(path.join(source.home, '-.partial')))
})

test('cli keeps backups off the terminal', { timeout: 60000 }, async function (t) {
  if (spawnSync('/bin/sh', ['-c', 'command -v script']).status !== 0) return t.comment('no script')

  const source = await createHome(t)
  const terminal = (args) => {
    const command = `"${os.execPath()}" "${BIN}" ${args}`
    const { status, stdout } = spawnSync('script', scriptArgs(command), {
      stdio: ['ignore', 'pipe', 'pipe'], // script on macOS does not take a socket
      env: { HOME: source.home, PATH: os.getEnv('PATH'), TERM: 'xterm' }
    })
    return { status, output: stdout.toString() }
  }

  for (const args of ['create -', 'inspect -', 'restore -']) {
    const { status, output } = terminal(args)
    t.is(status, 1, args)
    t.ok(/terminal|Pipe a backup/.test(output), output)
  }
})

test('cli mistakes and output', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const file = path.join(source.home, 'a.tar')

  for (const args of [
    ['create', '--nope'],
    ['nope'],
    ['inspect'],
    ['restore'],
    ['create', 'a', 'b'],
    ['restore', 'missing.tar'],
    ['restore', 'missing.tar', '--merge', '--force']
  ]) {
    const { status, stdout, stderr } = cli(source.home, ...args)
    t.is(status, 1, args.join(' '))
    t.ok(stderr.length > 0)
    t.absent((stdout + stderr).includes('    at '), 'no stack trace')
  }

  t.alike(
    fs.readdirSync(source.home).filter((name) => name.endsWith('.tar')),
    []
  )

  const dry = cli(source.home, 'create', file, '--dry-run')
  t.ok(dry.stdout.includes('Dry run, nothing written'))
  t.absent(fs.existsSync(file))

  const outputs = [dry, cli(source.home, 'create', file)]
  outputs.push(cli(source.home, 'create', file + '.json', '--json'))
  outputs.push(cli(source.home, 'inspect', file), cli(source.home, 'inspect', file, '--json'))
  t.ok(outputs[3].stdout.includes('is intact'))
  t.ok(outputs[3].stdout.includes('pear://'))
  t.ok(outputs[3].stdout.includes('default.public'))

  const target = await createHome(t)
  fs.writeFileSync(path.join(target.signing, 'default'), 'another secret')
  const would = cli(target.home, 'restore', file, '--force', '--dry-run')
  t.ok(would.stdout.includes('Would move aside: '), would.stdout)
  t.ok(would.stdout.includes('default'))
  t.ok(would.stdout.includes('nothing changed'))
  const merged = cli(target.home, 'restore', file, '--keys-only', '--merge')
  t.ok(merged.stdout.includes('Kept the existing signing key default'), merged.stdout)
  const apart = path.join(target.home, 'apart')
  const skipped = cli(target.home, 'restore', file, '--platform-dir', apart)
  t.ok(skipped.stdout.includes('Skipped signing keys'), skipped.stdout)
  outputs.push(would, merged, skipped, cli(target.home, 'restore', file, '--force', '--json'))

  // the real keys, from the backup itself
  const { stdout } = spawnSync('tar', ['-xOf', file, 'keys.json'])
  const secrets = []
  for (const { seed, cores } of JSON.parse(stdout.toString()).stores) {
    secrets.push(seed, ...cores.map(({ secretKey }) => secretKey.slice(0, 64)))
  }

  t.ok(secrets.length > 3)
  for (const { status, stdout, stderr } of outputs) {
    t.is(status, 0, stderr)
    t.absent(
      secrets.some((secret) => (stdout + stderr).includes(secret)),
      'no secrets'
    )
    t.absent((stdout + stderr).includes('encrypted secret'))
  }
})

// output with what differs each time replaced
function plain(text, home) {
  return text
    .split(path.dirname(platformDir(home)))
    .join('~/.config')
    .split(home)
    .join('~')
    .replace(/pear:\/\/\w{52}/g, 'pear://LINK')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'DATE')
    .replace(/bak-[\d-]+/g, 'bak-DATE')
    .replace(/[\d.]+ ?[kKM]?B\b/g, 'SIZE')
    .replace(/\d+ files/g, 'N files')
    .split(`${Bare.platform}-${Bare.arch}`)
    .join('PLATFORM')
    .trimEnd()
}

test('cli output, word for word', { timeout: 60000 }, async function (t) {
  const source = await createHome(t)
  const target = await emptyHome(t)
  const expected = {
    'create ../full.tar': `Backup from ~/.config/pear
  blind-peer N files, SIZE
  corestores N files, SIZE
  db N files, SIZE
  2 signing key files
! Skipped app-storage: app storage, add --include-apps to back it up
✔ TMP/full.tar SIZE
  1 writable links
! Not encrypted, and it contains private keys. See --age and --gpg`,
    'create ../keys.tar --keys-only': `Keys from ~/.config/pear
  2 signing key files
! Skipped app-storage: app storage, add --include-apps to back it up
✔ TMP/keys.tar SIZE
  1 writable links
! Not encrypted, and it contains private keys. See --age and --gpg`,
    'inspect ../full.tar': `✔ TMP/full.tar is intact
  Created    DATE on PLATFORM
  Contents   full, SIZE
  blind-peer N files, SIZE
  corestores N files, SIZE
  db N files, SIZE

Signing key files
  default
  default.public

Writable links
  pear://LINK length 3, corestores/platform-next`,
    'inspect ../keys.tar': `✔ TMP/keys.tar is intact
  Created    DATE on PLATFORM
  Contents   keys only, SIZE

Signing key files
  default
  default.public

Writable links
  pear://LINK length 3, corestores/platform-next`,
    'restore ../full.tar --dry-run': `Would restore backup of DATE to ~/.config/pear
Backup is intact. Dry run, nothing changed`,
    'restore ../full.tar': `✔ Restored backup of DATE to ~/.config/pear
  Signing key files added: default, default.public

! Before you stage, or otherwise write, to any of these links
  sync the latest version from a peer. Writing first can break the link for everyone.
  Do not use the original installation and this one at the same time.

  pear://LINK length 3`,
    'restore ../keys.tar --merge': `✔ Restored keys of DATE to ~/.config/pear
  blind-peer 0 of 0 keys added
  corestores/platform-next 0 of 2 keys added

! Before you stage, or otherwise write, to any of these links
  sync the latest version from a peer. Writing first can break the link for everyone.
  Do not use the original installation and this one at the same time.

  pear://LINK length 3`,
    'restore ../keys.tar --force': `✔ Restored keys of DATE to ~/.config/pear
  Previous data moved to ~/.config/pear.bak-DATE

! Before you stage, or otherwise write, to any of these links
  sync the latest version from a peer. Writing first can break the link for everyone.
  Do not use the original installation and this one at the same time.

  pear://LINK length 3`
  }

  const dir = fs.realpathSync(await t.tmp())
  for (const [command, text] of Object.entries(expected)) {
    const { home } = command.startsWith('restore') ? target : source
    const args = command.split(' ').map((arg) => arg.replace('..', dir))
    const { status, stdout, stderr } = cli(home, ...args)
    t.is(status, 0, stderr)
    t.is(plain(stdout.split(dir).join('TMP'), home), text, command)
  }

  // nothing to list
  const empty = await emptyHome(t)
  fs.mkdirSync(path.join(empty.platform, 'applings'), { recursive: true })
  const file = path.join(empty.home, 'a.tar')
  const created = cli(empty.home, 'create', file)
  t.is(created.status, 0, created.stderr)
  const { stdout } = cli(empty.home, 'inspect', file)
  t.absent(/Signing key files|Writable links/.test(stdout), stdout)
  const restored = cli((await emptyHome(t)).home, 'restore', file)
  t.absent(/added|Before you stage/.test(restored.stdout), restored.stdout)

  const other = Bare.platform === 'win32' ? 'linux' : 'win32'
  const writer = new ArchiveWriter(path.join(dir, 'other.tar'))
  await writer.json('manifest.json', {
    ...{ format: 1, mode: 'full', platform: other, createdAt: 'then' },
    ...{ components: [], deviceFiles: [], signingKeys: [], summary: [] }
  })
  await writer.json('keys.json', { stores: [] })
  await writer.finish()
  const foreign = cli((await emptyHome(t)).home, 'restore', path.join(dir, 'other.tar'))
  t.ok(foreign.stdout.includes(`! This backup is from ${other}`), foreign.stdout)
})

test('cli tells gpg which terminal to use', { timeout: 60000 }, async function (t) {
  if (spawnSync('/bin/sh', ['-c', 'command -v script']).status !== 0) return t.comment('no script')

  const source = await createHome(t)
  const dir = await t.tmp()
  const seen = path.join(dir, 'seen')
  const script = `#!/bin/sh\n[ "$1" = --version ] && exit 0\necho "$GPG_TTY" > "${seen}"\ncat\n`
  for (const name of ['gpg', 'age']) fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 })

  const create = (name, tool, extra, before = '') => {
    const command = before + `"${os.execPath()}" "${BIN}" create ${name} --${tool}`
    const { status, stdout } = spawnSync('script', scriptArgs(command), {
      stdio: ['ignore', 'pipe', 'pipe'], // script on macOS does not take a socket
      cwd: source.home,
      env: { HOME: source.home, PATH: dir + ':' + os.getEnv('PATH'), ...extra }
    })
    t.is(status, 0, stdout.toString())
    return fs.readFileSync(seen, 'utf8').trim()
  }

  t.ok(/^\/dev\/(pts\/|tty)/.test(create('a', 'gpg')))
  t.ok(/^\/dev\/(pts\/|tty)/.test(create('d', 'gpg', {}, 'echo | ')), 'when stdin is a pipe')
  t.is(create('b', 'gpg', { GPG_TTY: '/dev/mine' }), '/dev/mine')
  t.is(create('c', 'age'), '', 'only gpg needs it')
})

test('cli shortens a long list of links, with those of apps last', async function (t) {
  const source = await createHome(t)
  const app = await openStore(source.app)
  for (let i = 0; i < 20; i++) await app.get({ name: `core ${i}` }).ready()
  await app.close()

  const file = path.join(source.home, 'a.tar')
  t.is(cli(source.home, 'create', file, '--include-apps').status, 0)

  const count = (stdout) => stdout.split('pear://').length - 1
  const inspected = cli(source.home, 'inspect', file).stdout
  const restored = cli((await emptyHome(t)).home, 'restore', file).stdout
  for (const stdout of [inspected, restored]) {
    t.is(count(stdout), 20)
    t.ok(stdout.trimEnd().endsWith('  and 2 more, see inspect --json'), stdout)
  }

  const { links } = JSON.parse(cli(source.home, 'inspect', file, '--json').stdout)
  t.is(links.length, 22, 'all of them')
  t.is(links[0].store, 'corestores/platform-next')
  t.ok(inspected.includes(links[0].link))
})
