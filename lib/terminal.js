'use strict'
// Trimmed down from lib/terminal.js in holepunchto/pear, Apache-2.0
const tty = require('bare-tty')
const byteSize = require('tiny-byte-size')
const { isWindows } = require('which-runtime')

const isTTY = tty.isTTY(1)
const style = (open, close) => (s) => (isWindows || !isTTY ? s : `\x1B[${open}m${s}\x1B[${close}m`)

const ansi = {
  bold: style(1, 22),
  red: style(31, 39),
  green: style(32, 39),
  yellow: style(33, 39),
  gray: style(90, 39)
}
ansi.tick = isWindows ? '^' : ansi.green('✔')
ansi.cross = isWindows ? 'x' : ansi.red('✖')
ansi.warning = isWindows ? '!' : ansi.yellow('!')

// the first lines, and how many more there are
function shorten(lines, max = 20) {
  if (lines.length <= max) return lines

  return [...lines.slice(0, max), `  and ${lines.length - max} more, see inspect --json`]
}

module.exports = { ansi, byteSize, shorten }
