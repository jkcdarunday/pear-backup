# AGENTS.md

Unofficial backup and restore utility for [Pear](https://github.com/holepunchto/pear). Not affiliated with Holepunch.

If there is an `AGENTS.local.md`, read it too. It has instructions for one machine, and is not in the repository.

## Working rules

- Keep this file up to date as part of every change
- Real Pear data (`~/.config/pear`, `~/.pear`, app storage) is read-only. Never print key material
- Do not push, publish or upload anything unless asked
- Run scripts in Docker wherever possible, especially dependencies we did not write. Mount only what is needed, read-only where possible

## Commands

All through `scripts/docker.sh`, which mounts only this project and has no network. Set `NET=bridge` for npm.

- `NET=bridge ./scripts/docker.sh sh -c "npm ci && npm rebuild"`: install. Without the rebuild `node_modules/.bin/bare` can be missing, as three packages provide it
- `./scripts/docker.sh npm run lint`: check, fix with `npm run format`
- `./scripts/docker.sh npm test`: run all tests
- `./scripts/docker.sh npx brittle-bare test/<name>.test.js`: run one file. Files are independent, so they can run in parallel containers
- `./docs/demo.sh`: record `docs/demo.gif` again, when the output changes. Uses invented data

## Releasing

Only a maintainer releases. Update `CHANGELOG.md` and the version, run the tests, and check `npm pack --dry-run`: only the program may be in it. Then push a tag such as `v0.1.0`: `.github/workflows/release.yml` tests it and publishes to npm, through trusted publishing and the `npm` environment. Prefer that to a local `npm publish`, which skips `prepublishOnly` because of `ignore-scripts`. `npm-shrinkwrap.json` is published on purpose, because we use internals of `hypercore` and `hypercore-storage`, so installs must get the versions we tested. It replaces `package-lock.json`.

## Architecture

- `bin.js`, `cmd/`: CLI. Parses flags, prints the result. No other logic
- `ops/`: `create`, `restore` and `inspect` as plain async functions that return one result object
- `lib/archive.js`: reads and writes the tar and its checksums, and validates everything read
- `lib/stores.js`: finds corestores, exports and imports keys
- `lib/encryption.js`: runs `age` or `gpg`. We do no encryption ourselves
- `lib/swap.js`: puts restored data in place, all or nothing, with a journal
- `lib/dirs.js`: which platform and signing directories to use
- `lib/locks.js`: takes the locks Pear and its stores use
- `lib/cleanup.js`: removes temporary files when interrupted

The backup format is versioned by `FORMAT` in `constants.js`. Released versions must stay readable.

## Conventions

Keep it simple: plain functions, few dependencies, no abstraction until something needs it. Where that allows, follow the patterns in [Pear](https://github.com/holepunchto/pear):

- Runs on [Bare](https://github.com/holepunchto/bare), not Node.js: use `bare-*` modules (`bare-fs`, `bare-path`, `bare-os`)
- CommonJS with `'use strict'`
- Blank lines between steps: after a guard, around multi-line blocks, and before the final `return` of a longer function
- `paparam` for commands, one file per command in `cmd/` with its own flags, put together in `cmd/index.js`
- Errors have a `code` such as `ERR_EXISTS`
- `-` is stdin or stdout. `create -` prints everything else on stderr
- `--json` prints the result as one JSON object, `--dry-run|-d` for commands that write
- `brittle` for tests, `test/<name>.test.js` loaded in `test/all.mjs`
- `prettier-config-holepunch` and `lunte` for formatting and linting
- `.npmrc` sets `ignore-scripts=true`

## Safety invariants

- Never copy a store while something has it open. Hold the relevant lock for the whole copy
- Never copy a `CORESTORE` device file, or write its fields by hand. Leave it out and let Corestore recreate it. The one exception is a store with other files beside it, where restore creates one with the `device-file` module, because Corestore would otherwise move those files
- Never open a live store to read it. `exportKeys` works on a temporary read-only view
- Trust decrypted contents only after the tool has exited with 0
- Validate the whole backup before changing anything, and change existing data only through `lib/swap.js`. Everything there must be able to start again from any point
- Never output seeds or secret keys
- Never bypass the device file check on a live store by editing it, or by using `allowBackup`
- Never run an original and its restored copy side by side: they share keys, and writing from both forks the cores
- Never append to a restored core before it has synced to the latest length its peers have
- Never overwrite existing data on restore without an explicit flag
- Treat every backup as secret: it holds private keys, and is not encrypted by default. Create it with mode 0600, and say so to the user
- Test against synthetic stores in Docker, never against real data

## References

| Source                                                                      | Commit    | Why                                    |
| --------------------------------------------------------------------------- | --------- | -------------------------------------- |
| [holepunchto/pear](https://github.com/holepunchto/pear)                           | `cd14615` | Conventions, platform paths, locking   |
| [holepunchto/corestore](https://github.com/holepunchto/corestore)                 | `0939467` | Seed and key derivation, open options  |
| [holepunchto/hypercore-storage](https://github.com/holepunchto/hypercore-storage) | `a3c6929` | On-disk layout, use of the device file |
| [holepunchto/device-file](https://github.com/holepunchto/device-file)             | `45af763` | The checks that reject copied stores   |
