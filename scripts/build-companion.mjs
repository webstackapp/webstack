// Builds the companion (release) and copies it into app/resources/bin.
// electron-builder then puts it in the app resources (extraResources).
// Also writes the list of the licences of the libraries (licences.mjs).
// Optional: TARGET=<rust target triple> for a cross build.
// On Linux, the companion is linked with the oldest supported glibc.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeLicences } from './licences.mjs'
import { linuxSysroot, sysrootEnv, TARGET as LINUX } from './linux-sysroot.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.env.TARGET ?? (process.platform === 'linux' && process.arch === 'x64' ? LINUX : undefined)
const env = target === LINUX ? { ...process.env, ...sysrootEnv(await linuxSysroot(root)) } : process.env
const args = ['build', '--release', '-p', 'webstack', '--bin', 'webstack', ...(target ? ['--target', target] : [])]
execFileSync('cargo', args, { cwd: root, stdio: 'inherit', env })

const exe = process.platform === 'win32' ? 'webstack.exe' : 'webstack'
const src = join(root, 'target', ...(target ? [target] : []), 'release', exe)
const destDir = join(root, 'app', 'resources', 'bin')
mkdirSync(destDir, { recursive: true })
const dest = join(destDir, exe)
copyFileSync(src, dest)
if (process.platform !== 'win32') chmodSync(dest, 0o755)
console.log(`companion copied to ${dest}`)

const licences = join(root, 'app', 'resources', 'licences.json')
writeLicences(root, licences, target)
console.log(`licences written to ${licences}`)
