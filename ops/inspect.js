'use strict'
const fs = require('bare-fs')
const path = require('bare-path')
const { check } = require('../lib/encryption')
const { STDIO } = require('../lib/constants')
const { readArchive } = require('../lib/archive')
const { links } = require('../lib/stores')

// Reads to the end, so success means the backup is complete and intact.
// Must never return anything secret from keys.
module.exports = async function inspect({ file, encryption = null }) {
  check(encryption)
  if (file !== STDIO) file = path.resolve(file)
  const { manifest, keys } = await readArchive(file, { encryption })

  return {
    file,
    size: file === STDIO ? null : fs.statSync(file).size,
    version: manifest.version,
    createdAt: manifest.createdAt,
    platform: manifest.platform,
    arch: manifest.arch,
    mode: manifest.mode,
    components: manifest.summary,
    links: links(keys.stores),
    signingKeys: manifest.signingKeys
  }
}
