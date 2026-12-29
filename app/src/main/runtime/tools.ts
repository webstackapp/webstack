// The commands of a project: which programs `php`, `composer`, `node` or
// `pnpm` start (PROC-4, CMP-2, NODE-2).
//
// The programs of PHP, Node and Bun are on `PATH` themselves, because other
// programs start them without a shell. The scripts of Composer and the package
// managers need the PHP or the Node of the project, so each project has a
// folder with a small script for each of them.
import { mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { Project } from '@shared/project'
import { PROGRAMS, TOOLS, type Tool } from '@shared/tools'
import type { Builds } from '../builds'
import { GENERATED } from '../config/types'
import type { ClientPrograms } from '../services/clients'
import { writeChanged } from './files'

export interface ToolsInput {
  project: Pick<Project, 'php' | 'node'>
  platform: NodeJS.Platform
  builds: Builds
  /** The folder for the scripts. */
  dir: string
  /** The folder for the packages of `npm install -g`. */
  npm: string
  /** The programs for the databases of the project (SVC-32). */
  clients?: ClientPrograms
  /** Outside a project, a program of the system can do the work of a tool that is not installed. */
  optional?: boolean
}

/** What a command starts. */
export interface Program {
  /** For messages, for example `PHP 8.3` or `pnpm`. */
  title: string
  /** Null if it is not installed. */
  version: string | null
  /** The program with its first arguments. Empty if it is not installed. */
  argv: string[]
  /** Variables for this program only, if they are not set. */
  env?: Record<string, string>
  /** It is not installed, but a program of the system can do the work. */
  optional?: boolean
}

export interface ProjectTools {
  /** Folders for the start of `PATH`. */
  path: string[]
  /** The commands, by name. */
  programs: Map<string, Program>
  /** The scripts, by absolute path. */
  files: Record<string, string>
}

const TITLES: Record<Tool, string> = { composer: 'Composer', pnpm: 'pnpm', yarn: 'Yarn', bun: 'Bun' }

/** The folder of the npm package in a Node build. */
export const npmPackage = (node: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? join(dirname(node), 'node_modules', 'npm') : join(dirname(dirname(node)), 'lib', 'node_modules', 'npm')

/** The folder of the commands of global npm packages. */
export const npmCommands = (npm: string, platform: NodeJS.Platform): string => (platform === 'win32' ? npm : join(npm, 'bin'))

/** Composer and the package managers use their own config and cache folders (CMP-3, PM-6). */
export function projectTools({ project, platform, builds, dir, npm, clients, optional = false }: ToolsInput): ProjectTools {
  const programs = new Map<string, Program>()
  const php = project.php && builds.php(project.php.line, project.php.build)
  const node = project.node && builds.node(project.node.line)
  const none = (title: string): Program => ({ title, version: null, argv: [] })
  const phpProgram = php ? { title: `PHP ${php.version}`, version: php.version, argv: [php.php] } : none(`PHP ${project.php?.build ?? project.php?.line}`)
  const nodeProgram = node ? { title: `Node ${node.version}`, version: node.version, argv: [node.exe] } : none(`Node ${project.node?.line}`)
  if (project.php) programs.set('php', phpProgram)
  if (project.node) {
    programs.set('node', nodeProgram)
    for (const name of ['npm', 'npx']) {
      const file = node && join(npmPackage(node.exe, platform), 'bin', `${name}-cli.js`)
      programs.set(name, file ? { title: `${name} of Node ${node.version}`, version: node.version, argv: [node.exe, file] } : nodeProgram)
    }
  }

  const native: string[] = []
  for (const tool of TOOLS) {
    if (!(tool === 'composer' ? project.php : project.node)) continue
    const build = builds.tool(tool, project)
    if (!build) for (const name of PROGRAMS[tool]) programs.set(name, { ...none(TITLES[tool]), optional })
    for (const c of build?.commands ?? []) {
      const runner = c.with === 'php' ? phpProgram : c.with === 'node' ? nodeProgram : null
      const installed = { title: `${TITLES[tool]} ${build!.version}`, version: build!.version, argv: [...(runner?.argv ?? []), c.file, ...c.args] }
      programs.set(c.name, runner?.argv.length === 0 ? runner : installed)
      if (!c.with) native.push(dirname(c.file))
    }
  }

  for (const { name, version, argv, env } of clients?.programs ?? []) programs.set(name, { title: `${name} ${version}`, version, argv, env })
  for (const [name, title] of clients?.missing ?? []) programs.set(name, none(title))

  // The programs of a build are on `PATH` themselves. But PowerShell prefers
  // the file `npm.ps1` of a Node build, and by default Windows blocks scripts.
  const windows = platform === 'win32'
  const own = new Set<string>([...(php ? PROGRAMS.php : []), ...(node ? (windows ? ['node'] : PROGRAMS.node) : [])])
  const files = [...programs]
    .filter(([name, program]) => !own.has(name) && !program.optional)
    .map(([name, { title, argv, env = {} }]) => [
      join(dir, windows ? `${name}.cmd` : name),
      argv.length === 0 ? notInstalled(title, windows) : windows ? batch(argv, env, dir, name === 'npm' ? npm : null) : shell(argv, env),
    ])
  const folders = [php?.php, node?.exe].flatMap((p) => (p ? [dirname(p)] : []))
  const global = project.node ? [npmCommands(npm, platform)] : []
  return { path: [...new Set([dir, ...folders, ...native, ...global])], programs, files: Object.fromEntries(files) as Record<string, string> }
}

function shell(command: string[], env: Record<string, string>): string {
  const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`
  const vars = Object.entries(env).map(([name, value]) => `[ -n "\${${name}+x}" ] || export ${name}=${quote(value)}\n`)
  return `#!/bin/sh\n# ${GENERATED}\n${vars.join('')}exec ${command.map(quote).join(' ')} "$@"\n`
}

/**
 * Paths are relative to the script. cmd.exe reads the file in the code page of
 * the console, so a data folder with other characters would not work.
 *
 * With `npm`, the script removes the PowerShell scripts of the global packages
 * in that folder, as the shim does.
 */
function batch(command: string[], env: Record<string, string>, dir: string, npm: string | null): string {
  const text = (s: string): string => s.replaceAll('%', '%%')
  const path = (s: string): string => `%~dp0${text(relative(dir, s))}`
  const quote = (s: string): string => (/[/\\]/.test(s) ? `"${path(s)}"` : s)
  const vars = Object.entries(env).map(([name, value]) => `@if not defined ${name} set "${name}=${value.startsWith(dirname(dir)) ? path(value) : text(value)}"\r\n`)
  const clean = npm
    ? `@set code=%errorlevel%\r\n@for %%G in ("${path(join(npm, '*.ps1'))}") do @if exist "%%~dpnG.cmd" del "%%G"\r\n@exit /b %code%\r\n`
    : ''
  // The variables are for this program only.
  const local = vars.length || npm ? '@setlocal\r\n' : ''
  return `@rem ${GENERATED}\r\n${local}${vars.join('')}@${command.map(quote).join(' ')} %*\r\n${clean}`
}

/** 127 is the exit code of a shell for a command that it does not find. */
function notInstalled(what: string, windows: boolean): string {
  const text = `Webstack: ${what} is not installed.`
  return windows ? `@echo ${text} 1>&2\r\n@exit /b 127\r\n` : `#!/bin/sh\n# ${GENERATED}\necho '${text}' >&2\nexit 127\n`
}

/** Writes the scripts, and removes those of tools that the project does not have now. */
export async function writeTools(dir: string, { files }: Pick<ProjectTools, 'files'>): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeChanged(files, 0o700)
  const old = (await readdir(dir)).map((name) => join(dir, name)).filter((path) => !(path in files))
  for (const path of old) await rm(path, { force: true })
}

/** Writes the files that the programs for the databases need, and removes those of other services. They have passwords. */
export async function writeClients(dir: string, files: Record<string, string>): Promise<void> {
  const used = new Set(Object.keys(files).map((path) => dirname(path)))
  for (const folder of used) await mkdir(folder, { recursive: true, mode: 0o700 })
  await writeChanged(files, 0o600)
  const old = await readdir(dir).catch(() => [])
  for (const path of old.map((name) => join(dir, name))) if (!used.has(path)) await rm(path, { recursive: true, force: true })
}
