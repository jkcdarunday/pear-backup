# pear-backup

Unofficial backup and restore utility for [Pear](https://github.com/holepunchto/pear). Not affiliated with or endorsed by Holepunch.

> A backup contains private keys. Anyone who can read one can act as you and publish to your links. **Backups are not encrypted** unless you use `--age` or `--gpg`.

> Version 0.x, tested on Linux x64 only. Keep your original data until you have checked a restore, for example with `restore --platform-dir`.

![Making a backup, checking it, and restoring it on another computer](docs/demo.gif)

## Install

Runs on [Bare](https://github.com/holepunchto/bare), which has to be installed too:

```sh
npm install -g bare pear-backup
```

From source, run `npm install && npm rebuild`, then `npx bare bin.js` instead of `pear-backup`.

## Usage

Close all Pear apps and run `pear sidecar shutdown` first.

```sh
pear-backup create [file]
pear-backup inspect <file>
pear-backup restore <file>
```

### `create [file]`

Backs up the platform corestore, database, blind peer store and the signing keys in `~/.pear`. Runtime files that Pear downloads again are left out. The Pear directory is not changed.

- `--keys-only`: only private keys, not the data in the stores
- `--include-apps`: include `app-storage`, which can be large
- `--age` or `--gpg`: encrypt with a passphrase, see [Encryption](#encryption)
- `--dry-run`, `--json`

### `restore <file>`

Checks the whole backup before changing anything, and stops if there is existing data. Needs free space for a second copy.

It is all or nothing. If something fails, what was done is undone. If the process is killed or the power fails halfway, run `restore` again before you start Pear: it finishes the interrupted restore, and does nothing else.

- `--force`: move existing data aside to `<pear directory>.bak-<time>`, then restore. Nothing is deleted
- `--keys-only`: restore only keys, also from a full backup
- `--keys-only --merge`: add the link keys to your existing stores, which keep their own identity and data. It works on a copy, and moves the old stores aside. With `--include-apps` backups it can refuse the store of an app that keeps other data in it, and then changes nothing
- `--dry-run`, `--json`

### Other directories

`create` and `restore` use the directories of an installed Pear. To use others, for example for Pear run from source, a directory on a mounted disk or a test restore:

- `--platform-dir <path>`: instead of the Pear directory. Pear run from source uses `pear/` in its checkout
- `--signing-dir <path>`: instead of `~/.pear`

With only `--platform-dir`, signing keys are skipped, so that `~/.pear` is not mixed with another installation. Add `--signing-dir ~/.pear` to include them. With only `--signing-dir`, the default Pear directory is still used.

### `inspect <file>`

Verifies a backup to the end and lists what is in it, never the keys themselves. It shows the first 20 links, `--json` has all of them.

## Encryption

`--age` and `--gpg` run [age](https://github.com/FiloSottile/age) or GnuPG, which must be installed. They ask for the passphrase themselves, and the unencrypted backup is never written to disk. Use the same flag to read the backup again:

```sh
pear-backup create pear.tar.age --age
pear-backup inspect pear.tar.age --age
pear-backup restore pear.tar.age --age
```

These are ordinary age and gpg files: `age -d -o pear.tar pear.tar.age` works too. A lost passphrase cannot be recovered.

For anything else, such as hardware keys, pipe. `-` stands for stdout or stdin:

```sh
pear-backup create - | gpg -e -r you@example.com > pear.tar.gpg
gpg -d pear.tar.gpg | pear-backup restore -

pear-backup create - | age -r age1yubikey1... > pear.tar.age
age -d -i yubikey.txt pear.tar.age | pear-backup restore -
```

In a pipe, `pear-backup` cannot see whether the other tool failed. Run `inspect -` on a new backup before you rely on it. A damaged backup is still refused on restore, but one that was tampered with may not be. Without encryption, a file written through `>` can be readable by other users: run `umask 077` first.

## Format

A plain tar with `SHA256SUMS` as its last file. To check one by hand, extract it and run `sha256sum -c SHA256SUMS`. The checksums find damage, not deliberate changes.

`keys.json` holds private keys in plain text.

## After a restore

- **Sync a link before you write to it.** If peers have a newer version than the backup, staging first creates a conflict that breaks the link for everyone
- Corestore ties each store to its place on disk with a `CORESTORE` file, so a copied store does not open. Backups leave that file out, and Corestore makes a new one when Pear first opens the store
- **Do not use the original and the restored installation at the same time**, even after a keys-only restore:
  - Writing to a link from both creates the same conflict, which is permanent
  - Both have the same network identity, so they cannot connect to each other, and peers may drop the connection to one of them. This stops when only one is running
- After `--keys-only --merge` both can run, because the existing installation keeps its own network identity. They still share the link keys, so only write to each link from one of them
- A keys-only restore has no contents. They come back from peers, so anything no peer has is lost

## Not included

Apps that keep data outside the Pear directory, such as Keet.

## License

Apache-2.0
