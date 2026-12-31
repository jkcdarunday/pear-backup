'use strict'

function error(code) {
  return (msg) => Object.assign(new Error(msg), { code })
}

module.exports = {
  ERR_INVALID_INPUT: error('ERR_INVALID_INPUT'),
  ERR_NOT_FOUND: error('ERR_NOT_FOUND'),
  ERR_EXISTS: error('ERR_EXISTS'),
  ERR_INTERRUPTED: error('ERR_INTERRUPTED'),
  ERR_LOCKED: error('ERR_LOCKED'),
  ERR_INVALID_BACKUP: error('ERR_INVALID_BACKUP'),
  ERR_ENCRYPTION: error('ERR_ENCRYPTION'),
  ERR_CHANGED: error('ERR_CHANGED'),
  ERR_KEY_EXPORT: error('ERR_KEY_EXPORT'),
  ERR_KEY_IMPORT: error('ERR_KEY_IMPORT')
}
