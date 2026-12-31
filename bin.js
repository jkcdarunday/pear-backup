#!/usr/bin/env bare
'use strict'
const cleanup = require('./lib/cleanup')

cleanup.handle()
require('./cmd')(Bare.argv.slice(2))
