// The project registry: one file per project and the rules between
// projects. It never writes in a project root (PRJ-5).
import { EventEmitter } from 'node:events'
import { mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { hostnameWarnings } from '@shared/hostname'
import {
  allHostnames,
  defaultWorkers,
  devHostname,
  duplicateSchema,
  newProjectSchema,
  PROJECT_ID,
  PROJECT_SCHEMA,
  projectSchema,
  webSchema,
  type CommandInput,
  type CustomExtension,
  type DuplicateInput,
  type NewProject,
  type Project,
  type ProjectPatch,
  type ProjectProblem,
  type ProjectProposal,
  type ProjectView,
} from '@shared/project'
import { AppError } from '@shared/result'
import type { Attachment } from '@shared/service'
import type { Settings } from '@shared/settings'
import type { DataFolder } from '../storage/data-folder'
import { readJson, writeJson } from '../storage/json-file'
import type { SettingsStore } from '../storage/settings'
import { uniqueId } from '@shared/slug'
import { checkLocal } from './local-folder'

/** `change`: a project was added, changed or removed. */
export class ProjectRegistry extends EventEmitter<{ change: [] }> {
  private readonly projects = new Map<string, Project>()
  private readonly bad: ProjectProblem[] = []
  /** Changes run one after the other, so two of them cannot take the same port or hostname. */
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly data: DataFolder,
    private readonly settings: SettingsStore,
  ) {
    super()
  }

  static async open(data: DataFolder, settings: SettingsStore): Promise<ProjectRegistry> {
    const reg = new ProjectRegistry(data, settings)
    let names: string[] = []
    try {
      names = await readdir(data.projects)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const file = join(data.projects, name)
      // One bad file must not hide the other projects (PRJ-34).
      try {
        const p = await readJson(file, {
          schema: projectSchema,
          version: PROJECT_SCHEMA,
          migrations: {},
          backups: data.backups,
        })
        if (!p) continue
        if (`${p.id}.json` !== name) throw new AppError('INVALID', `${file}: the ID "${p.id}" is not the file name`)
        reg.projects.set(p.id, p)
      } catch (e) {
        reg.bad.push({ file, reason: (e as Error).message })
      }
    }
    return reg
  }

  problems(): readonly ProjectProblem[] {
    return this.bad
  }

  get(id: string): Project {
    const p = this.projects.get(id)
    if (!p) throw new AppError('NOT_FOUND', `There is no project "${id}".`)
    return p
  }

  all(): Project[] {
    return [...this.projects.values()].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    )
  }

  list(): Promise<ProjectView[]> {
    return Promise.all(
      this.all().map(async (project) => ({ project, folder_missing: !(await isFolder(project.root)) })),
    )
  }

  /** Defaults for a new project (PRJ-12, DOM-2). It changes nothing. */
  propose(from: { name: string } | { root: string }, home: string): ProjectProposal {
    const defaults = this.settings.get().defaults
    const name = 'name' in from ? from.name : basename(from.root)
    const id = uniqueId(name, this.usedIds())
    return {
      name,
      root: 'root' in from ? from.root : join(defaults.projects_folder ?? join(home, 'Projects'), id),
      hostname: `${id}.${defaults.tld}`,
    }
  }

  create(input: NewProject): Promise<Project> {
    return this.exclusive(async () => {
      const n = parse(newProjectSchema, input)
      const defaults = this.settings.get().defaults
      const root = n.create_folder ? await this.checkNewRoot(n.root) : await this.checkRoot(n.root)
      const id = uniqueId(n.name, this.usedIds())
      const hostnames = n.hostnames ?? [`${id}.${defaults.tld}`]
      const port = this.freePort()
      const phpLine = n.php_line ?? defaults.php_line
      if (n.mode === 'php' && !phpLine) throw new AppError('INVALID', 'A PHP project needs a PHP version.')
      const project = parse(projectSchema, {
        schema: PROJECT_SCHEMA,
        id,
        name: n.name.trim(),
        root,
        mode: n.mode,
        php: n.mode === 'php' ? { line: phpLine, extensions: n.php_extensions ?? {}, workers: defaultWorkers(process.platform) } : null,
        node: n.node === undefined ? defaultNode(n.mode, defaults) : n.node,
        server: { type: n.server ?? defaults.server, port },
        web: webSchema.parse(n.web ?? {}),
        commands: this.complete(n.commands ?? [], port, hostnames[0]!),
        hostnames,
        https: n.https ?? (defaults.https ? 'redirect' : 'off'),
        hosts_mode: hostnames.some((h) => hostnameWarnings(h).includes('public-domain')) ? 'remove' : 'keep',
      })
      project.proxy_command = firstServer(project)
      this.checkRules(project)
      // After all checks, so a refused project leaves no folder.
      if (n.create_folder) await makeFolder(root)
      return this.save(project)
    })
  }

  /**
   * A new project with the settings of a project (PRJ-46). `files` copies the
   * files of the user before the project is in the list. The caller adds the
   * services.
   */
  duplicate(id: string, input: DuplicateInput, files: (project: Project) => Promise<void>): Promise<Project> {
    return this.exclusive(async () => {
      const old = this.get(id)
      const n = parse(duplicateSchema, input)
      const exists = isAbsolute(n.root) && (await isFolder(n.root))
      const root = exists ? await this.checkRoot(n.root) : await this.checkNewRoot(n.root)
      const [before] = old.hostnames
      /** The other names stay only if they are below the primary one. All others belong to the old project. */
      const move = (h: string): string | null => (h.endsWith(`.${before}`) ? `${h.slice(0, -before!.length)}${n.hostname}` : null)
      const port = this.freePort()
      const commands = old.commands.map((c): CommandInput => {
        if (!c.serves_http) return c
        const { hostname } = c.serves_http
        return { ...c, serves_http: { ...c.serves_http, hostname: hostname && (move(hostname) ?? devHostname(c.id, n.hostname)) } }
      })
      const isPublic = hostnameWarnings(n.hostname).includes('public-domain')
      const project = parse(projectSchema, {
        ...old,
        id: uniqueId(n.name, this.usedIds()),
        name: n.name.trim(),
        root,
        server: { ...old.server, port },
        hostnames: [n.hostname, ...old.hostnames.slice(1).flatMap((h) => move(h) ?? [])],
        hosts_mode: isPublic && old.hosts_mode === 'keep' ? 'remove' : old.hosts_mode,
        commands: this.complete(commands, port, n.hostname),
        services: [],
        pinned: false,
      })
      this.checkRules(project)
      await files(project)
      if (!exists) await makeFolder(root)
      return this.save(project)
    })
  }

  update(id: string, patch: ProjectPatch): Promise<Project> {
    return this.exclusive(async () => {
      const old = this.get(id)
      const next: Record<string, unknown> = { ...old }
      for (const [key, value] of Object.entries(patch)) {
        if (['schema', 'id', 'root', 'services'].includes(key)) throw new AppError('INVALID', `"${key}" cannot change.`)
        if (value === undefined) continue
        // Their files must agree with the list (PHP-12).
        if (key === 'php' && isObject(value) && 'custom_extensions' in value) throw new AppError('INVALID', '"custom_extensions" cannot change here.')
        const before = next[key]
        next[key] = isObject(before) && isObject(value) ? { ...before, ...value } : value
      }
      if (patch.commands) next['commands'] = this.complete(patch.commands, old.server.port, (patch.hostnames ?? old.hostnames)[0]!, old)
      // The manual file is for one server type (WEB-24).
      if (patch.server?.type && patch.server.type !== old.server.type) {
        next['server'] = { ...(next['server'] as Project['server']), manual: patch.server.manual ?? false }
      }
      const [before] = old.hostnames
      const project = parse(projectSchema, next)
      const [primary] = project.hostnames
      if (!patch.commands && primary !== before) {
        // The hostnames of the processes stay below the primary hostname.
        for (const { serves_http: http } of project.commands) {
          if (http?.hostname?.endsWith(`.${before}`)) http.hostname = `${http.hostname.slice(0, -before!.length)}${primary}`
        }
      }
      // The process can be gone, or serve HTTP only from now.
      if (!patch.proxy_command && !servesHttp(project, project.proxy_command)) project.proxy_command = firstServer(project)
      this.checkRules(project)
      return this.save(project)
    })
  }

  /** The services that the project uses. Only the service manager changes them. */
  setServices(id: string, services: Attachment[], extension?: string): Promise<Project> {
    return this.exclusive(async () => {
      const p = this.get(id)
      // The choice of the user wins.
      const php = p.php && extension !== undefined ? { ...p.php, extensions: { [extension]: true, ...p.php.extensions } } : p.php
      return this.save(parse(projectSchema, { ...p, services, php }))
    })
  }

  /** Only `CustomExtensions` changes them. */
  setCustomExtensions(id: string, custom_extensions: CustomExtension[]): Promise<Project> {
    return this.exclusive(async () => {
      const p = this.get(id)
      if (!p.php) throw new AppError('INVALID', 'The project does not use PHP.')
      return this.save(parse(projectSchema, { ...p, php: { ...p.php, custom_extensions } }))
    })
  }

  /** The user moved the project folder (PRJ-48). */
  relocate(id: string, root: string): Promise<Project> {
    return this.exclusive(async () => this.save({ ...this.get(id), root: await this.checkRoot(root, id) }))
  }

  /**
   * Removes the project from the app, with its configs, logs and certificate
   * (PRJ-51). It does not touch the project root (PRJ-50). The caller stops
   * the project first.
   */
  remove(id: string): Promise<void> {
    return this.exclusive(async () => {
      this.get(id)
      if (!PROJECT_ID.test(id)) throw new AppError('INVALID', `"${id}" is not a project ID.`)
      const { data } = this
      for (const dir of [data.projectConfig(id), data.projectRun(id), data.projectLogs(id), data.projectCerts(id)]) {
        // A new certificate can arrive at the same moment.
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
      await rm(this.data.project(id), { force: true })
      this.projects.delete(id)
      this.emit('change')
    })
  }

  /**
   * Another program uses the port of the project, so the project gets a new
   * one (architecture.md 8.3). `busy` has the ports that must not be used.
   */
  newPort(id: string, busy: ReadonlySet<number>): Promise<Project> {
    return this.exclusive(async () => {
      const p = this.get(id)
      return this.save({ ...p, server: { ...p.server, port: this.freePort(busy) } })
    })
  }

  /** The same for a process that serves HTTP. */
  newCommandPort(id: string, command: string, busy: ReadonlySet<number>): Promise<Project> {
    return this.exclusive(async () => {
      const p = this.get(id)
      const port = this.freePort(busy)
      return this.save({ ...p, commands: p.commands.map((c) => (c.id === command && c.serves_http ? { ...c, serves_http: { ...c.serves_http, port } } : c)) })
    })
  }

  /** The ports that the project files have. */
  usedPorts(): Set<number> {
    return new Set([...this.projects.values()].flatMap((p) => [p.server.port, ...p.commands.flatMap((c) => c.serves_http?.port ?? [])]))
  }

  /**
   * Gives a port to each process that has none. It does not change later
   * (PROC-10). `{hostname}` in the hostname of a process is the primary one.
   */
  private complete(commands: CommandInput[], server: number, primary: string, old?: Project): CommandInput[] {
    const used = new Set([server])
    return commands.map((c) => {
      if (!c.serves_http) return c
      const hostname = c.serves_http.hostname?.replace('{hostname}', primary)
      c = { ...c, serves_http: { ...c.serves_http, hostname } }
      if (c.serves_http?.fixed) return c
      const before = old?.commands.find((o) => o.id === c.id)?.serves_http
      const port = before && !before.fixed ? before.port : this.freePort(used)
      used.add(port)
      return { ...c, serves_http: { ...c.serves_http, port } }
    })
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async save(project: Project): Promise<Project> {
    await writeJson(this.data.project(project.id), project)
    this.projects.set(project.id, project)
    this.emit('change')
    return project
  }

  /** IDs of bad files are used too, so a new project cannot overwrite them. */
  private usedIds(): Set<string> {
    const bad = this.bad.map((b) => b.file.slice(this.data.projects.length + 1, -'.json'.length))
    return new Set([...this.projects.keys(), ...bad])
  }

  /** The lowest port of the range that no project uses. */
  private freePort(busy: ReadonlySet<number> = new Set()): number {
    const { port_min, port_max } = this.settings.get().network
    const used = new Set([...busy, ...this.usedPorts()])
    for (let port = port_min; port <= port_max; port++) if (!used.has(port)) return port
    throw new AppError('NO_FREE_PORT', `All ports from ${port_min} to ${port_max} are in use.`)
  }

  /** Rules of one project against itself and the others. */
  private checkRules(project: Project): void {
    if (project.mode === 'php' && !project.php) throw new AppError('INVALID', 'A PHP project needs a PHP version.')
    const seen = new Set<string>()
    for (const h of allHostnames(project)) {
      if (seen.has(h)) throw new AppError('INVALID', `The hostname "${h}" is in the list twice.`)
      seen.add(h)
    }
    const ports = new Set([project.server.port])
    for (const { name, kind, serves_http } of project.commands) {
      if (!serves_http) continue
      if (kind === 'task') throw new AppError('INVALID', `"${name}" is a task. Only a process can serve HTTP.`)
      if (ports.has(serves_http.port)) throw new AppError('INVALID', `The port ${serves_http.port} of "${name}" is in use in this project.`)
      ports.add(serves_http.port)
    }
    if (project.proxy_command !== null && !servesHttp(project, project.proxy_command)) {
      throw new AppError('INVALID', `The project has no process "${project.proxy_command}" that serves HTTP.`)
    }
    for (const { path, command } of project.web.proxy_routes) {
      if (command !== undefined && !servesHttp(project, command)) {
        throw new AppError('INVALID', `The proxy route "${path}" needs the process "${command}", which does not serve HTTP or does not exist.`)
      }
    }
    for (const other of this.projects.values()) {
      if (other.id === project.id) continue
      const taken = allHostnames(other).find((h) => seen.has(h))
      if (taken) throw new AppError('HOSTNAME_IN_USE', `The project "${other.name}" uses the hostname "${taken}".`)
      if (other.server.port === project.server.port) {
        throw new AppError('INVALID', `The project "${other.name}" uses the port ${project.server.port}.`)
      }
    }
  }

  /** Returns the real path. Refuses a folder that is in, or contains, another root (PRJ-17). */
  private async checkRoot(input: string, self?: string): Promise<string> {
    if (!isAbsolute(input)) throw new AppError('INVALID', 'The project folder must be an absolute path.')
    await checkLocal(input)
    if (!(await isFolder(input))) throw new AppError('FOLDER_MISSING', `The folder "${input}" does not exist.`)
    const root = await realpath(input)
    await this.checkOverlap(root, self)
    return root
  }

  /** The same for a folder that `create` or a clone makes. An empty folder is accepted too. */
  async checkNewRoot(input: string): Promise<string> {
    if (!isAbsolute(input)) throw new AppError('INVALID', 'The project folder must be an absolute path.')
    await checkLocal(input)
    const root = await futurePath(resolve(input))
    // The drive can be a network folder although the new folder does not exist yet.
    await checkLocal(root)
    await this.checkOverlap(root)
    const files = await readdir(root).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      if (e.code === 'ENOTDIR') throw new AppError('INVALID', `"${input}" is not a folder.`)
      throw e
    })
    if (files.length > 0) {
      throw new AppError('INVALID', `The folder "${input}" is not empty. To use it, select "Existing folder".`)
    }
    return root
  }

  private async checkOverlap(root: string, self?: string): Promise<void> {
    const data = await realpath(this.data.path).catch(() => resolve(this.data.path))
    if (overlaps(root, data)) {
      throw new AppError('FOLDER_IN_USE', 'The folder contains, or is in, the data folder of Webstack.')
    }
    for (const p of this.projects.values()) {
      if (p.id === self) continue
      const other = await realpath(p.root).catch(() => p.root)
      if (overlaps(root, other)) {
        const how = contains(root, other) && contains(other, root) ? 'is the folder of' : contains(other, root) ? 'is in the folder of' : 'contains the folder of'
        throw new AppError('FOLDER_IN_USE', `The folder ${how} the project "${p.name}".`)
      }
    }
  }
}

function defaultNode(mode: Project['mode'], { node_line, package_manager }: Settings['defaults']): Project['node'] {
  return mode === 'proxy' && node_line ? { line: node_line, pm: package_manager, pm_line: null } : null
}

const servesHttp = ({ commands }: Project, id: string | null): boolean => commands.some((c) => c.id === id && c.serves_http)
const firstServer = ({ commands }: Project): string | null => commands.find((c) => c.serves_http)?.id ?? null

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value)
  if (!r.success) throw new AppError('INVALID', z.prettifyError(r.error))
  return r.data
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The real path that a new folder gets: links in the part that exists are resolved. */
async function futurePath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw e
    return join(await futurePath(dirname(path)), basename(path))
  }
}

async function makeFolder(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true })
  } catch (e) {
    throw new AppError('INVALID', `The folder "${path}" cannot be made: ${(e as Error).message}`)
  }
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** The default file systems of macOS and Windows ignore case. */
const fold = (p: string): string => (process.platform === 'linux' ? p : p.toLowerCase())

function contains(parent: string, child: string): boolean {
  const rel = relative(fold(parent), fold(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function overlaps(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a)
}
