import test from 'brittle'

await import('./unit.test.js')
await import('./archive.test.js')
await import('./full.test.js')
await import('./keys.test.js')
await import('./layouts.test.js')
await import('./details.test.js')
await import('./safety.test.js')
await import('./faults.test.js')
await import('./crash.test.js')
await import('./process.test.js')
await import('./cli.test.js')

export default test
