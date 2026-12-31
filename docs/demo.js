'use strict'
// Makes a home with invented Pear data for the demo: bare docs/demo.js <home>
const fs = require('bare-fs')
const { createHome } = require('../test/helper')

const home = Bare.argv[2]
fs.mkdirSync(home, { recursive: true })

createHome({ tmp: async () => home }).then(({ platform }) =>
  fs.rmSync(platform + '/app-storage', { recursive: true })
)
