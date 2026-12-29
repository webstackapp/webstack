// Checks that each program and library in a folder works with the oldest glibc
// that the app supports, and starts the companion with that glibc.
// Usage: node scripts/check-glibc.mjs app/dist/linux-unpacked
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GLIBC, linuxSysroot } from './linux-sysroot.mjs'

/** The versions of glibc in the output of `objdump -p` that are newer than `limit`. */
export function tooNew(objdump, limit) {
  const parts = (version) => version.split('.').map(Number)
  const [major, minor] = parts(limit)
  const found = new Set([...objdump.matchAll(/\bGLIBC_(\d+\.\d+)/g)].map((m) => m[1]))
  return [...found].filter((v) => {
    const [a, b] = parts(v)
    return a > major || (a === major && b > minor)
  })
}

function isElf(path) {
  const start = Buffer.alloc(4)
  const file = openSync(path, 'r')
  try {
    readSync(file, start, 0, 4, 0)
  } finally {
    closeSync(file)
  }
  return start.toString('latin1') === '\x7fELF'
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2]
  if (!folder) throw new Error('Usage: check-glibc.mjs <folder>')
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter(isElf)
  const companion = files.find((f) => f.endsWith('/resources/bin/webstack'))
  if (!companion) throw new Error(`The companion is not in ${folder}`)
  let bad = 0
  for (const file of files) {
    const versions = tooNew(execFileSync('objdump', ['-p', file], { encoding: 'utf8' }), GLIBC)
    if (versions.length === 0) continue
    bad++
    console.error(`${file} needs glibc ${versions.join(', ')}. The oldest supported version is ${GLIBC}.`)
  }
  if (bad > 0) process.exit(1)
  const lib = join(await linuxSysroot(join(dirname(fileURLToPath(import.meta.url)), '..')), 'lib/x86_64-linux-gnu')
  const version = execFileSync(join(lib, 'ld-linux-x86-64.so.2'), ['--library-path', lib, companion, '--version'], { encoding: 'utf8' })
  console.log(`${files.length} files work with glibc ${GLIBC}. The companion starts with it: ${version.trim()}`)
}
