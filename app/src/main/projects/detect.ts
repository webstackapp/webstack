// Finds out what is in a project folder (functional spec PRJ-21, PRJ-22). It
// only reads files. A file that is too large or not valid does not stop it.
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import semver from 'semver'
import type { Detection, Difference, Found, FoundLine, Preset } from '@shared/detect'
import type { CommandInput, PhpExtensionState, Project } from '@shared/project'
import { AppError } from '@shared/result'
import { PACKAGE_MANAGERS, type PackageManager } from '@shared/tools'
import { checkLocal } from './local-folder'
import { readSmall } from './read'
import { withServerArgs } from './scripts'

/** The lines that this system can have, in any order. Empty while the app has no catalog. */
export type Available = Record<'php' | 'node' | Exclude<PackageManager, 'npm'>, readonly string[]>
/** The lines to use if a range permits them. */
export type Preferred = Partial<Record<'php' | 'node', string | null>>

/** Names of the Node releases with long-term support. */
const LTS: Record<string, string> = {
  argon: '4', boron: '6', carbon: '8', dubnium: '10', erbium: '12', fermium: '14', gallium: '16', hydrogen: '18', iron: '20', jod: '22', krypton: '24',
}

type Json = Record<string, unknown>
const object = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {})
const string = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

export async function detect(root: string, available: Available, preferred: Preferred = {}): Promise<Detection> {
  if (!isAbsolute(root)) throw new AppError('INVALID', 'The project folder must be an absolute path.')
  await checkLocal(root)
  const names = await readdir(root).catch(() => null)
  if (!names) throw new AppError('FOLDER_MISSING', `The folder "${root}" does not exist.`)
  const folder = new Folder(root, new Set(names), preferred)
  const composer = await folder.json('composer.json')
  const pkg = await folder.json('package.json')
  const versions = await folder.toolVersions()
  const deps = { ...object(pkg?.['devDependencies']), ...object(pkg?.['dependencies']) }
  const [preset, file] = await findPreset(folder, composer, pkg, deps)

  const php = await findPhp(folder, composer, versions, available.php)
  const node = await findNode(folder, pkg, versions, available.node)
  const manager = findManager(folder, pkg, available)
  const pm = manager?.value.pm ?? 'npm'
  // Of a PHP project, only the assets use Node.
  const assets = PHP.has(preset) && 'vite' in deps
  // Slim and other frameworks have the same folder.
  const inPublic = preset === 'laravel' || preset === 'symfony' || (preset === 'php' && !folder.has('index.php') && (await folder.exists('public', 'index.php')))
  const usesNode = PROXY.has(preset) || assets
  return {
    preset,
    file,
    mode: PROXY.has(preset) ? 'proxy' : preset === 'static' ? 'static' : 'php',
    web: {
      document_root: inPublic ? 'public' : '',
      url_handling: preset === 'wordpress' ? 'wordpress' : inPublic ? 'front-controller' : 'none',
    },
    php,
    node,
    package_manager: manager,
    extensions: Object.keys(object(composer?.['require']))
      .filter((name) => name.toLowerCase().startsWith('ext-'))
      .map((name) => name.slice(4).toLowerCase().replace(/^zend-opcache$/, 'opcache')),
    commands: usesNode ? serving(preset, pm, object(pkg?.['scripts'])) : [],
    install: [...(composer ? [task('composer-install', 'composer install')] : []), ...(pkg && usesNode ? [task(`${pm}-install`, `${pm} install`)] : [])],
    git: await findGit(root),
    notes: folder.notes,
  }
}

const PROXY: ReadonlySet<Preset> = new Set<Preset>(['next', 'nuxt', 'vite', 'node'])
const PHP: ReadonlySet<Preset> = new Set<Preset>(['laravel', 'symfony', 'wordpress', 'php'])

const task = (id: string, cmd: string): CommandInput => ({ id, name: cmd, kind: 'task', cmd })

class Folder {
  readonly notes: string[] = []

  constructor(
    private readonly root: string,
    private readonly names: ReadonlySet<string>,
    readonly preferred: Preferred,
  ) {}

  has(name: string): boolean {
    return this.names.has(name)
  }

  /** The first name that agrees. */
  find(pattern: RegExp): string | null {
    return [...this.names].sort().find((n) => pattern.test(n)) ?? null
  }

  async exists(...path: string[]): Promise<boolean> {
    return stat(join(this.root, ...path)).then(() => true, () => false)
  }

  /** Null if the file does not exist, or if the app cannot use it. */
  async text(name: string): Promise<string | null> {
    if (!this.names.has(name)) return null
    try {
      return await readSmall(join(this.root, name))
    } catch (e) {
      this.notes.push(`"${name}" was not used: ${(e as Error).message}`)
      return null
    }
  }

  async json(name: string): Promise<Json | null> {
    const text = await this.text(name)
    if (text === null) return null
    try {
      return object(JSON.parse(text))
    } catch {
      this.notes.push(`"${name}" was not used: it is not valid JSON.`)
      return null
    }
  }

  /** The first line with text, without a comment. */
  async line(name: string): Promise<string | null> {
    return lines(await this.text(name))[0] ?? null
  }

  /** The file of asdf and mise: a tool and its versions on each line. */
  async toolVersions(): Promise<Map<string, string>> {
    const text = lines(await this.text('.tool-versions')).map((l) => l.split(/\s+/))
    return new Map(text.flatMap(([tool, version]) => (tool && version ? [[tool, version]] : [])))
  }
}

const lines = (text: string | null): string[] => (text ?? '').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)

async function findPreset(folder: Folder, composer: Json | null, pkg: Json | null, deps: Json): Promise<[Preset, string | null]> {
  if (folder.has('artisan')) return ['laravel', 'artisan']
  if (folder.has('symfony.lock')) return ['symfony', 'symfony.lock']
  if (await folder.exists('bin', 'console')) return ['symfony', 'bin/console']
  for (const name of ['wp-config.php', 'wp-config-sample.php', 'wp-includes']) if (folder.has(name)) return ['wordpress', name]
  if ('next' in deps) return ['next', 'package.json']
  if ('nuxt' in deps) return ['nuxt', 'package.json']
  const php = composer ? 'composer.json' : folder.find(/\.php$/i)
  // A PHP project can also have Vite, for its assets.
  if ('vite' in deps && !php) return ['vite', 'package.json']
  if (php) return ['php', php]
  if (pkg) return ['node', 'package.json']
  if (folder.has('index.html')) return ['static', 'index.html']
  return ['php', null]
}

// --- Versions ---

/** The preferred line if it has a version in the range, otherwise the newest one that has. */
function best(range: string, available: readonly string[], preferred: string | null | undefined): string | null {
  const first = (line: string): number => Number(line === preferred)
  const sorted = [...available].sort((a, b) => first(b) - first(a) || b.localeCompare(a, 'en', { numeric: true }))
  return sorted.find((line) => semver.intersects(range, `${line}.x`)) ?? null
}

function pick(folder: Folder, what: 'PHP' | 'Node', wanted: string, file: string, range: string | null, available: readonly string[]): FoundLine | null {
  if (!available.length) return null
  if (range === null || semver.validRange(range) === null) {
    folder.notes.push(`"${file}" asks for ${what} "${wanted}", which Webstack does not understand.`)
    return null
  }
  const value = best(range, available, folder.preferred[what === 'PHP' ? 'php' : 'node'])
  if (value === null) {
    folder.notes.push(`"${file}" asks for ${what} "${wanted}", which is not available.`)
    return null
  }
  return { value, file, wanted }
}

/** Composer has its own syntax: `|` for "or", a comma for "and", and `~8.1` for all 8.x from 8.1. */
export function composerRange(constraint: string): string {
  return constraint
    .split(/\|\|?/)
    .map((part) =>
      part
        .replace(/@\w+/g, '')
        .replace(/\s*,\s*/g, ' ')
        .replace(/(!=|<>)\s*[\w.*-]+/g, '')
        .replace(/([<>=~^])\s+/g, '$1')
        .replace(/~\s*(\d+)\.(\d+)(?![\d.])/g, '>=$1.$2.0 ^$1')
        .trim(),
    )
    .join(' || ')
}

/** From the most exact file to the least exact one. */
async function findPhp(folder: Folder, composer: Json | null, versions: Map<string, string>, available: readonly string[]): Promise<FoundLine | null> {
  const exact = (v: string): string | null => {
    const m = /(\d+)\.(\d+)/.exec(v)
    return m && `${m[1]}.${m[2]}.x`
  }
  const file = await folder.line('.php-version')
  if (file) return pick(folder, 'PHP', file, '.php-version', exact(file), available)
  const tool = versions.get('php')
  if (tool) return pick(folder, 'PHP', tool, '.tool-versions', exact(tool), available)
  const platform = string(object(object(composer?.['config'])['platform'])['php'])
  if (platform) return pick(folder, 'PHP', platform, 'composer.json', exact(platform), available)
  const constraint = string(object(composer?.['require'])['php'])
  return constraint ? pick(folder, 'PHP', constraint, 'composer.json', composerRange(constraint), available) : null
}

async function findNode(folder: Folder, pkg: Json | null, versions: Map<string, string>, available: readonly string[]): Promise<FoundLine | null> {
  const newest = Math.max(0, ...available.map(Number))
  const lts = Math.max(0, ...available.map(Number).filter((n) => n % 2 === 0))
  /** The words that nvm and other version managers know. */
  const range = (v: string): string => {
    const name = v.toLowerCase().replace(/^lts[/-]/, '')
    if (['node', 'latest', 'current', 'stable'].includes(name)) return `${newest}.x`
    if (['lts', '*', '-1', 'lts/*'].includes(name)) return lts ? `${lts}.x` : '*'
    return LTS[name] ? `${LTS[name]}.x` : v
  }
  const sources: [string | null | undefined, string][] = [
    [await folder.line('.nvmrc'), '.nvmrc'],
    [await folder.line('.node-version'), '.node-version'],
    [versions.get('nodejs') ?? versions.get('node'), '.tool-versions'],
    [string(object(pkg?.['volta'])['node']), 'package.json'],
    [string(object(pkg?.['engines'])['node']), 'package.json'],
  ]
  const source = sources.find(([v]) => v)
  return source ? pick(folder, 'Node', source[0]!, source[1], range(source[0]!), available) : null
}

const LOCKFILES: [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'],
]

function findManager(folder: Folder, pkg: Json | null, available: Available): Found<{ pm: PackageManager; line: string | null }> | null {
  const field = string(pkg?.['packageManager'])
  const [, name, major] = /^([a-z]+)@(\d+)/.exec(field ?? '') ?? []
  const pm = PACKAGE_MANAGERS.find((p) => p === name)
  if (pm) {
    // npm is a part of Node, so it has no line of its own.
    if (pm === 'npm') return { value: { pm, line: null }, file: 'package.json' }
    const known = !available[pm].length || available[pm].includes(major!)
    if (!known) folder.notes.push(`"package.json" asks for "${field}", which is not available. Webstack uses a different version.`)
    return { value: { pm, line: known ? major! : null }, file: 'package.json' }
  }
  if (field) folder.notes.push(`"package.json" asks for the package manager "${field}", which Webstack does not have.`)
  const lock = LOCKFILES.find(([file]) => folder.has(file))
  return lock ? { value: { pm: lock[1], line: null }, file: lock[0] } : null
}

// --- Commands ---

/** The name and the title of the process of a preset. */
const SERVERS: Partial<Record<Preset, [id: string, title: string]>> = { next: ['next', 'Next.js'], nuxt: ['nuxt', 'Nuxt'], node: ['node', 'Node'] }

function serving(preset: Preset, pm: PackageManager, scripts: Json): CommandInput[] {
  const name = ['dev', 'start'].find((s) => string(scripts[s]))
  if (!name) return []
  const [id, title] = SERVERS[preset] ?? ['vite', 'Vite']
  const cmd = withServerArgs(`${pm} run ${name}`, pm, string(scripts[name])!)
  return [{ id, name: title, kind: 'process', cmd, serves_http: { hostname: PHP.has(preset) ? 'vite.{hostname}' : null } }]
}

// --- Git ---

/** Reads the files of Git, because Git is optional (GIT-1). */
async function findGit(root: string): Promise<Detection['git']> {
  try {
    let dir = join(root, '.git')
    if ((await stat(dir)).isFile()) {
      // A worktree or a submodule.
      const target = /^gitdir:\s*(.+)$/m.exec(await readSmall(dir))![1]!.trim()
      dir = isAbsolute(target) ? target : join(root, target)
    }
    const head = await readSmall(join(dir, 'HEAD'))
    const common = await readSmall(join(dir, 'commondir')).then((c) => (isAbsolute(c.trim()) ? c.trim() : join(dir, c.trim())), () => dir)
    const config = await readSmall(join(common, 'config')).catch(() => '')
    return { remote: remoteUrl(config), branch: /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null }
  } catch {
    return null
  }
}

/** The URL of `origin`, or of the first remote, without a password. */
function remoteUrl(config: string): string | null {
  const remotes = [...config.matchAll(/^\s*\[remote "([^"]+)"\]([^[]*)/gm)]
  const remote = remotes.find((r) => r[1] === 'origin') ?? remotes[0]
  const url = /^\s*url\s*=\s*(.+)$/m.exec(remote?.[2] ?? '')?.[1]?.trim()
  return url ? url.replace(/^([a-z+]+:\/\/)[^/@]*@/i, '$1') : null
}

// --- Detect again ---

/**
 * What is different in the folder (PRJ-24). The user accepts or ignores each
 * entry. `extensions` is the state of the installed PHP build, if there is one.
 */
export function differences(project: Project, d: Detection, extensions: PhpExtensionState[] | null): Difference[] {
  const out: Difference[] = []
  const add = (field: Difference['field'], now: string | null, found: string, patch: Difference['patch']): void => {
    if (now !== found) out.push({ field, now, found, patch })
  }
  // Without a file that shows a preset, the default says nothing about the project.
  if (d.file !== null) {
    if (d.mode !== 'php' || project.php || d.php) {
      add('mode', project.mode, d.mode, { mode: d.mode, ...(d.mode === 'php' && !project.php && d.php && { php: { line: d.php.value } }) })
    }
    if (d.mode !== 'proxy') {
      add('document_root', project.web.document_root, d.web.document_root, { web: { document_root: d.web.document_root } })
      add('url_handling', project.web.url_handling, d.web.url_handling, { web: { url_handling: d.web.url_handling } })
    }
  }
  if (d.php && project.php) add('php', project.php.line, d.php.value, { php: { line: d.php.value, build: null } })
  if (d.node) add('node', project.node?.line ?? null, d.node.value, { node: { line: d.node.value } })
  if (d.package_manager && project.node) {
    const { pm, line } = d.package_manager.value
    const text = (name: string, l: string | null): string => (l === null ? name : `${name} ${l}`)
    // A lockfile says nothing about the version.
    const now = text(project.node.pm, line === null ? null : project.node.pm_line)
    add('package_manager', now, text(pm, line), { node: { pm, pm_line: line ?? (pm === project.node.pm ? project.node.pm_line : null) } })
  }
  for (const { name, on } of extensions ?? []) {
    if (!on && d.extensions.includes(name)) add('extension', null, name, { php: { extensions: { ...project.php?.extensions, [name]: true } } })
  }
  for (const c of d.commands) {
    if (project.commands.some((own) => own.id === c.id || own.cmd === c.cmd)) continue
    add('command', null, c.cmd, { commands: [...project.commands, c] })
  }
  return out
}
