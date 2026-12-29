// Finds the programs of the user. An app that starts from the desktop does not
// get the `PATH` of a shell, so this code also looks in the usual folders.
import { access, constants, readdir, stat } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import type { KnownApp, Target } from './known'

export interface Computer {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  home: string
}

/** The program and its arguments. */
export type Start = (target: Target) => string[]

const MORE: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'],
  linux: ['/usr/local/bin', '/usr/bin', '/snap/bin', '/var/lib/flatpak/exports/bin'],
}
const MORE_HOME: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['.local/bin'],
  linux: ['.local/bin', '.local/share/JetBrains/Toolbox/scripts'],
}

/** The value of a variable. Windows does not care about upper and lower case. */
const variable = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  env[name] ?? Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]

/** The folders of `PATH`, then the usual ones that it does not have. */
export function searchPath({ platform, env, home }: Computer): string[] {
  const path = platform === 'win32' ? win32 : posix
  const own = (variable(env, 'PATH') ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))
  return [...new Set([...own, ...(MORE[platform] ?? []), ...(MORE_HOME[platform] ?? []).map((dir) => path.join(home, dir))])]
}

/** The path of a command, or null. */
export async function findCommand(name: string, computer: Computer): Promise<string | null> {
  for (const dir of searchPath(computer)) {
    const file = join(dir, computer.platform === 'win32' ? `${name}.exe` : name)
    if (await isProgram(file, computer.platform)) return file
  }
  return null
}

export async function findApp(app: KnownApp, computer: Computer): Promise<Start | null> {
  const { platform, home } = computer
  if (platform === 'darwin') return findMacApp(app, home)
  const place = platform === 'win32' ? app.win32 : app.linux
  for (const at of place?.at ?? []) {
    const exe = platform === 'win32' ? await findPath(at, computer) : await findCommand(at, computer)
    if (exe) return (target) => [exe, ...app.args(target)]
  }
  return null
}

async function findMacApp({ darwin: place, args }: KnownApp, home: string): Promise<Start | null> {
  for (const name of place?.at ?? []) {
    const bundle = await findBundle(name, home)
    if (!bundle) continue
    const cli = place?.cli && join(bundle, place.cli)
    if (cli && (await exists(cli))) return (target) => [cli, ...args(target)]
    // `-n` gives the arguments also to an application that runs. The new process ends after that.
    if (place?.asArgs) return (target) => ['/usr/bin/open', '-n', '-a', bundle, '--args', ...args(target)]
    return ({ path }) => ['/usr/bin/open', '-a', bundle, path]
  }
  return null
}

/** The path of an application of macOS, or null. */
export async function findBundle(name: string, home: string): Promise<string | null> {
  for (const dir of ['/Applications', join(home, 'Applications'), '/Applications/Setapp', '/System/Applications/Utilities']) {
    const bundle = join(dir, name)
    if (await exists(bundle)) return bundle
  }
  return null
}

/** Replaces the variables and the `*` of a path on Windows. The newest version wins. */
export async function findPath(pattern: string, { env }: Computer): Promise<string | null> {
  let known = true
  const path = pattern.replace(/%([^%]+)%/g, (_, name: string) => {
    const value = variable(env, name)
    known &&= !!value
    return value ?? ''
  })
  if (!known) return null
  const star = path.split(/[/\\]/).findIndex((part) => part.includes('*'))
  if (star === -1) return (await exists(path)) ? path : null
  const parts = path.split(/[/\\]/)
  const dir = parts.slice(0, star).join(win32.sep)
  const [start = '', end = ''] = parts[star]!.split('*')
  const names = (await readdir(dir).catch(() => [])).filter((n) => n.startsWith(start) && n.endsWith(end))
  for (const name of names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const file = [dir, name, ...parts.slice(star + 1)].join(win32.sep)
    if (await exists(file)) return file
  }
  return null
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

async function isProgram(path: string, platform: NodeJS.Platform): Promise<boolean> {
  if (!(await stat(path).then((s) => s.isFile(), () => false))) return false
  return platform === 'win32' || access(path, constants.X_OK).then(() => true, () => false)
}
