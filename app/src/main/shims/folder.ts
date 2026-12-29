// The folder of the shims (architecture.md 7). It has a copy of the companion,
// `webstack`, and one link to it for each command. The path of the companion
// in the app is not sufficient: with an AppImage, it exists only while the app
// runs, and on Windows a shim that runs would block an update of the app.
import { randomBytes } from 'node:crypto'
import { copyFile, link, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../storage/json-file'

/** The end of the name of a program that runs and that a new one replaced (Windows). */
const OLD = '.old'

export interface ShimFolder {
  dir: string
  /** The companion in the app. */
  companion: string
  /** The commands. */
  names: readonly string[]
  platform?: NodeJS.Platform
}

export async function writeShims({ dir, companion, names, platform = process.platform }: ShimFolder): Promise<void> {
  const windows = platform === 'win32'
  const file = (name: string): string => join(dir, windows ? `${name}.exe` : name)
  const copy = file('webstack')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const name of await readdir(dir)) {
    // It can still run. Then a later start of the app removes it.
    if (name.endsWith(OLD)) await rm(join(dir, name), { force: true }).catch(() => undefined)
  }

  const program = await readFile(companion)
  if (!(await readFile(copy).then((old) => old.equals(program), () => false))) {
    // A copy of the system would also copy the mark of a download on macOS.
    if (windows) await replace(copy, (path) => writeFileAtomic(path, program, 0o755))
    else await writeFileAtomic(copy, program, 0o755)
  }

  const wanted = new Set([copy, ...names.map(file)])
  for (const path of (await readdir(dir)).map((name) => join(dir, name))) {
    if (!wanted.has(path) && !path.endsWith(OLD)) await remove(path, windows)
  }
  for (const path of wanted) {
    if (path === copy) continue
    if (!windows) {
      if ((await readlink(path).catch(() => null)) === 'webstack') continue
      await rm(path, { recursive: true, force: true })
      await symlink('webstack', path)
    } else if (!(await sameFile(path, copy))) {
      // For example, exFAT has no hard links.
      await replace(path, (to) => link(copy, to).catch(() => copyFile(copy, to)))
    }
  }
}

/**
 * For a global package, npm writes `x.cmd` and `x.ps1`. PowerShell prefers the
 * second one, and by default Windows blocks scripts. The shim of npm
 * does the same, because the app does not always run.
 */
export async function removePowerShellScripts(dir: string): Promise<void> {
  const names = new Set(await readdir(dir).catch(() => []))
  for (const name of names) {
    if (name.endsWith('.ps1') && names.has(name.replace(/ps1$/, 'cmd'))) await rm(join(dir, name), { force: true })
  }
}

/** The two are links to one file, or have the same content. */
async function sameFile(path: string, copy: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([path, copy].map((p) => stat(p, { bigint: true })))
    if (a!.ino === b!.ino && a!.dev === b!.dev) return true
    return a!.size === b!.size && (await readFile(path)).equals(await readFile(copy))
  } catch {
    return false
  }
}

/** Windows does not write to a program that runs and does not delete it, but it can get a different name. */
async function replace(path: string, make: (path: string) => Promise<void>): Promise<void> {
  const next = `${path}.${randomBytes(4).toString('hex')}.new`
  try {
    await make(next)
    await remove(path, true)
    await rename(next, path)
  } catch (e) {
    await rm(next, { force: true })
    throw e
  }
}

async function remove(path: string, windows: boolean): Promise<void> {
  try {
    await rm(path, { recursive: !windows, force: true })
  } catch (e) {
    if (!windows) throw e
    await rename(path, `${path}.${randomBytes(4).toString('hex')}${OLD}`)
  }
}
