// The runtime manager (functional spec 6.1, architecture.md 5). It decides
// what to install, update and remove. The companion does the work.
import { EventEmitter } from 'node:events'
import semver from 'semver'
import { phpLines } from '@shared/php-lines'
import type { Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { BuildRemove } from '@shared/rpc/BuildRemove'
import type { Catalog } from '@shared/rpc/Catalog'
import type { CatalogBuild } from '@shared/rpc/CatalogBuild'
import type { CatalogLine } from '@shared/rpc/CatalogLine'
import type { CatalogPackage } from '@shared/rpc/CatalogPackage'
import type { CatalogRefresh } from '@shared/rpc/CatalogRefresh'
import type { CatalogRequirement } from '@shared/rpc/CatalogRequirement'
import type { CatalogResult } from '@shared/rpc/CatalogResult'
import type { CatalogSysdep } from '@shared/rpc/CatalogSysdep'
import type { DownloadStart } from '@shared/rpc/DownloadStart'
import type { SysdepId } from '@shared/rpc/SysdepId'
import type { SysdepInstall } from '@shared/rpc/SysdepInstall'
import type { SysdepState } from '@shared/rpc/SysdepState'
import type { TaskDoneEvent } from '@shared/rpc/TaskDoneEvent'
import type { TaskProgressEvent } from '@shared/rpc/TaskProgressEvent'
import {
  isActive, type AppRelease, type CatalogStatus, type Download, type InstallOptions, type RuntimeLine, type RuntimePackage, type RuntimesView,
  type SystemDependency,
} from '@shared/runtimes'
import { instanceTitle, isDatabase, serviceOf, type Instance } from '@shared/service'
import { isLive, type ProjectStatus } from '@shared/status'
import { isTool, neededPhp, neededTools, toolLine } from '@shared/tools'
import type { Available } from '../projects/detect'
import type { ProjectRegistry } from '../projects/registry'
import type { Companion } from '../runtime/runner'
import type { DataFolder } from '../storage/data-folder'
import { clearDownloads, freeSpace } from '../storage/disk'
import type { SettingsStore } from '../storage/settings'
import { compareBuilds, compareVersions, exactBuild, type InstalledBuild, type InstalledBuilds } from './installed'

const CHECK_EVERY_MS = 24 * 3600 * 1000

/** The front router. It runs while the app runs. */
const ROUTER = 'caddy'

/** `line` of a download that is a system dependency. */
const SYSDEP = ''

/** The part of `ProjectRunner` that the manager uses. */
export interface Runner {
  status(id: string): ProjectStatus
  apply(id: string): Promise<void>
  found(id: string, part: 'build'): void
  on(event: 'status', fn: () => void): unknown
}

/** The part of `Services` that the manager uses. */
export interface ServiceUsers {
  /** The instances that use the installed line of a package. */
  using(pkg: string, line: string): Instance[]
  /** The same, if they run now. */
  running(pkg: string, line: string): Instance[]
  /** A build came or went. */
  buildsChanged(): void
  /** The package has a new build. */
  updated(pkg: string, line: string): Promise<void>
  /** The packages of the services that a project uses. */
  packages(project: Project): { package: string; line: string | null }[]
}

export interface RuntimeOptions {
  /** The version of this app. */
  version: string
  companion: Companion & { on(event: 'ready', fn: () => void): unknown }
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  builds: InstalledBuilds
  runner: Runner
  router: { restart(): Promise<void> }
  services: ServiceUsers
  /** The shims start the newest builds. */
  shims: { update(): Promise<void> }
  /** Free bytes on the disk of the data folder. */
  freeSpace?: () => Promise<number>
}

interface Found {
  pkg: CatalogPackage
  line: CatalogLine
  build: CatalogBuild
}

export class RuntimeManager extends EventEmitter<{ change: [RuntimesView]; downloads: [Download[]] }> {
  private catalog: Catalog | null = null
  private status: CatalogStatus = { checking: false, fetched_at: null, expired: false, error: null }
  /** Installed version of each system dependency that the app has checked. */
  private versions = new Map<string, string | null>()
  private list: Download[] = []
  private count = 0
  private busy = false
  /** The task in the companion. `resolve` ends the wait for it. */
  private task: { id: string; resolve: (done: TaskDoneEvent) => void } | null = null
  /** ID of the download that the user cancelled last. */
  private cancelling: string | null = null

  constructor(private readonly o: RuntimeOptions) {
    super()
    const { companion, projects, runner } = o
    companion.on('ready', () => void this.start())
    companion.on('event', (method, params) => {
      if (method === 'task.progress') this.onProgress(params as TaskProgressEvent)
      if (method === 'task.done') this.onDone(params as TaskDoneEvent)
    })
    companion.on('exit', () => this.onExit())
    projects.on('change', () => this.changed())
    runner.on('status', () => this.changed())
  }

  /** The cached catalog comes first, so the app works at once and offline (RT-7). */
  private async start(): Promise<void> {
    await this.refresh({ cached: true })
    await this.prune()
    await this.check()
  }

  /** Checks for a new catalog each day while the app runs. */
  checkDaily(): void {
    setInterval(() => void this.check(), CHECK_EVERY_MS).unref()
  }

  /** Gets the current catalog (UPD-2). The view has the error, if there is one. */
  async check(): Promise<void> {
    if (this.status.checking) return
    this.status = { ...this.status, checking: true }
    this.changed()
    await this.refresh({ cached: false })
  }

  private async refresh(params: CatalogRefresh): Promise<void> {
    try {
      const r = await this.o.companion.call<CatalogResult>('catalog.refresh', params)
      this.catalog = r.catalog
      this.status = { checking: false, fetched_at: r.fetched_at, expired: r.expired, error: r.error?.message ?? null }
    } catch (e) {
      this.status = { ...this.status, checking: false, error: (e as Error).message }
    }
    await this.checkSysdeps()
    this.changed()
  }

  /** The user or another program can change them at any time. */
  private async checkSysdeps(): Promise<void> {
    const versions = new Map<string, string | null>()
    for (const { id } of this.catalog?.sysdeps ?? []) {
      const params: SysdepId = { id }
      try {
        versions.set(id, (await this.o.companion.call<SysdepState>('sysdep.check', params)).version)
      } catch (e) {
        console.error(`check of ${id}: ${(e as Error).message}`)
      }
    }
    this.versions = versions
  }

  /** Is the installed version new enough for the installed builds, and for `more`? */
  private sysdep(dep: CatalogSysdep, more: CatalogRequirement[] = []): SystemDependency {
    const builds = this.o.builds.all().filter((b) => b.requires.some((r) => r.id === dep.id))
    const needs = [...builds.flatMap((b) => b.requires), ...more].filter((r) => r.id === dep.id)
    const minimum = [dep.check.min_file_version, ...needs.map((r) => r.min_version)]
      .filter((v) => v !== null)
      .reduce<string | null>((a, b) => (a === null || compareVersions(b, a) > 0 ? b : a), null)
    const version = this.versions.get(dep.id) ?? null
    return {
      id: dep.id,
      name: dep.name,
      version,
      minimum,
      ok: version !== null && (minimum === null || compareVersions(version, minimum) >= 0),
      needed_by: [...new Set(builds.map((b) => b.name))],
    }
  }

  /** The system dependencies that a build needs and the system does not have. */
  private missing(build: CatalogBuild): CatalogSysdep[] {
    return (this.catalog?.sysdeps ?? []).filter((dep) => {
      return this.versions.has(dep.id) && build.requires.some((r) => r.id === dep.id) && !this.sysdep(dep, build.requires).ok
    })
  }

  view(): RuntimesView {
    const packages = new Map<string, RuntimePackage & { lines: RuntimeLine[] }>()
    const add = (id: string, kind: string, name: string): RuntimePackage => {
      const pkg = packages.get(id) ?? { id, kind, name, required: id === ROUTER, lines: [] }
      packages.set(id, pkg)
      return pkg
    }
    for (const p of this.catalog?.packages ?? []) {
      add(p.id, p.kind, p.name).lines.push(...p.lines.map((l) => this.line(p.id, l.line, l)))
    }
    // Installed builds that are not in the catalog stay visible.
    for (const b of this.o.builds.all()) {
      const { lines } = add(b.package, b.kind, b.name)
      if (!lines.some((l) => l.line === b.line)) lines.push(this.line(b.package, b.line, null))
    }
    for (const p of packages.values()) p.lines.sort((a, b) => compareVersions(b.line, a.line))
    const sysdeps = (this.catalog?.sysdeps ?? []).filter((d) => this.versions.has(d.id)).map((d) => this.sysdep(d))
    return { catalog: this.status, app: this.newerApp(), packages: [...packages.values()], sysdeps }
  }

  /** The check of the app version makes no request of its own. */
  private newerApp(): AppRelease | null {
    const app = this.catalog?.app
    const version = semver.valid(app?.version)
    return app && version && semver.gt(version, this.o.version) ? { version, page: app.page } : null
  }

  private line(pkg: string, line: string, entry: CatalogLine | null): RuntimeLine {
    const newest = entry?.builds[0]
    const installed = this.o.builds.newest(pkg, line)
    const update = newest !== undefined && installed !== null && compareBuilds(newest, installed) > 0
    // An install changes a running project if it gives an update, or a newer line of a package that has no line in the project.
    const active = this.o.builds.newest(pkg)
    const replaces = update || (newest !== undefined && active !== null && !hasLine(pkg) && compareBuilds(newest, active) > 0)
    return {
      line,
      status: entry?.status ?? null,
      eol: entry?.eol ?? null,
      reason: entry?.reason ?? null,
      newest: newest ? { version: newest.version, revision: newest.revision, size: downloadSize(newest) } : null,
      installed: installed ? { version: installed.version, revision: installed.revision, size: installed.size } : null,
      update,
      used_by: this.users(pkg, line).map((p) => p.name),
      restarts: replaces ? this.running(pkg, line).map((p) => p.name) : [],
      needs: newest ? this.missing(newest).map((d) => d.name) : [],
    }
  }

  /** Projects that use an installed line. */
  private users(pkg: string, line: string): Project[] {
    if (!hasLine(pkg) && this.o.builds.newest(pkg)?.line !== line) return []
    return this.o.projects.all().filter((p) => this.uses(p, pkg, line))
  }

  private uses(p: Project, pkg: string, line: string): boolean {
    if (pkg === 'php') return p.php?.line === line
    if (pkg === 'node') return p.node?.line === line
    if (pkg === 'nginx' || pkg === 'apache') return p.server.type === pkg
    if (serviceOf(pkg)) return this.o.services.packages(p).some((s) => s.package === pkg && (s.line === null || s.line === line))
    return isTool(pkg) && neededTools(p).includes(pkg) && toolLine(p, pkg, this.o.builds.lines(pkg)) === line
  }

  /** Running projects that use the newest build of the line, or would use it after an install. */
  private running(pkg: string, line: string): Project[] {
    // A new build of a tool is active at the next start of a command.
    if (isTool(pkg)) return []
    if (serviceOf(pkg)) {
      const ids = new Set(this.o.services.running(pkg, line).map((i) => i.id))
      return this.o.projects.all().filter((p) => p.services.some((s) => ids.has(s.instance)))
    }
    const up = (p: Project): boolean => {
      const { state, commands } = this.o.runner.status(p.id)
      return (pkg !== 'node' && state !== 'stopped') || commands.some((c) => isLive(c) && p.commands.find((x) => x.id === c.id)?.kind === 'process')
    }
    return this.o.projects
      .all()
      .filter((p) => this.uses(p, pkg, line) && !(pkg === 'php' && p.php?.build) && up(p))
  }

  /** The lines that a project can use on this system. */
  available(): Available {
    const { packages } = this.view()
    const of = (id: string): string[] =>
      packages.find((p) => p.id === id)?.lines.filter((l) => l.newest ?? l.installed).map((l) => l.line) ?? []
    const php = of('php')
    return { php: php.length ? php : phpLines(process.platform).map((l) => l.line), node: of('node'), pnpm: of('pnpm'), yarn: of('yarn'), bun: of('bun') }
  }

  /** A build of the catalog, null if the catalog does not have it now. */
  entry(build: Pick<InstalledBuild, 'package' | 'version' | 'revision'>): CatalogBuild | null {
    const lines = this.catalog?.packages.find((p) => p.id === build.package)?.lines ?? []
    return lines.flatMap((l) => l.builds).find((b) => compareBuilds(b, build) === 0) ?? null
  }

  downloads(): Download[] {
    return this.list
  }

  /** Installs or updates a line to its newest build (RT-3). Returns before the download ends. */
  install(pkg: string, line: string, options: InstallOptions = {}): void {
    this.add([this.find(pkg, line)], options)
  }

  /** Installs what a project needs and does not have (PRJ-31, RT-10). */
  installFor(id: string, options: InstallOptions = {}): Found[] {
    const project = this.o.projects.get(id)
    const { builds } = this.o
    const missing: Found[] = []
    for (const pkg of [ROUTER, project.server.type]) if (!builds.newest(pkg)) missing.push(this.find(pkg, null))
    const php = neededPhp(project)
    if (php && !builds.newest('php', php.line)) missing.push(this.find('php', php.line))
    if (project.node && !builds.newest('node', project.node.line)) missing.push(this.find('node', project.node.line))
    for (const tool of neededTools(project)) {
      const pkg = this.catalog?.packages.find((p) => p.id === tool)
      // A project can run without Composer.
      if (!pkg && tool === 'composer') continue
      const { name = tool, lines = [] } = pkg ?? {}
      const line = toolLine(project, tool, builds.lines(tool)) ?? toolLine(project, tool, lines.filter((l) => l.builds.length).map((l) => l.line))
      // Only a command uses it, and the command says what is missing.
      if (line === null && project.node?.pm !== tool) continue
      if (line === null) throw new AppError('NOT_FOUND', `The catalog has no ${name} for Node ${project.node?.line}.`)
      if (!builds.newest(tool, line)) missing.push(this.find(tool, line))
    }
    for (const s of this.o.services.packages(project)) {
      if (!builds.newest(s.package, s.line ?? undefined)) missing.push(this.find(s.package, s.line))
    }
    this.add(missing, options)
    return missing
  }

  /** The same, and waits for the end of the downloads. */
  async installForAndWait(id: string, options: InstallOptions = {}): Promise<void> {
    await Promise.all(this.installFor(id, options).map((found) => this.ended(found)))
  }

  /** Installs a build if it is missing, and waits for the end of the download. */
  async installAndWait(pkg: string, line: string, options: InstallOptions = {}): Promise<void> {
    if (this.o.builds.newest(pkg, line)) return
    this.install(pkg, line, options)
    await this.ended(this.find(pkg, line))
  }

  /** Installs a tool that the app itself needs, and waits for the end of the download. */
  async installTool(id: string): Promise<void> {
    if (this.o.builds.newest(id)) return
    const found = this.find(id, null)
    this.add([found], {})
    await this.ended(found)
  }

  /** Waits for the end of an active download. */
  private ended({ pkg, line }: Found): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const check = (list: Download[]): void => {
        const d = list.find((x) => x.package === pkg.id && x.line === line.line)
        if (d && isActive(d)) return
        this.off('downloads', check)
        if (d?.state === 'done') resolve()
        else reject(d ? new AppError('COMPANION', `The download of ${d.name} failed. ${d.error}`) : new AppError('CANCELLED', 'The download was cancelled.'))
      }
      this.on('downloads', check)
    })
  }

  /** Installs or updates a system dependency. The click of the user is the agreement. */
  installSysdep(id: string, options: InstallOptions = {}): void {
    this.checkExpired(options)
    this.addSysdeps([this.findSysdep(id)])
    void this.work()
  }

  private findSysdep(id: string): CatalogSysdep {
    const dep = this.catalog?.sysdeps.find((d) => d.id === id)
    if (!dep) throw new AppError('NOT_FOUND', `${id} is not in the catalog.`)
    return dep
  }

  /** The newest build of a line. Without `line`: of the newest supported line. */
  private find(id: string, wanted: string | null): Found {
    const pkg = this.catalog?.packages.find((p) => p.id === id)
    const lines = (pkg?.lines ?? []).filter((l) => (wanted === null ? l.status === 'active' : l.line === wanted))
    const line = lines.sort((a, b) => compareVersions(b.line, a.line))[0]
    const build = line?.builds[0]
    if (!pkg || !line || !build) {
      const what = `${pkg?.name ?? id}${wanted === null ? '' : ` ${wanted}`}`
      const why = this.catalog ? (line?.reason ?? 'The catalog has no build for this system.') : 'The app has no catalog yet.'
      throw new AppError('NOT_FOUND', `${what} is not available. ${why}`)
    }
    return { pkg, line, build }
  }

  private add(builds: Found[], options: InstallOptions): void {
    const wanted = builds.filter(({ pkg, line, build }) => {
      const installed = this.o.builds.newest(pkg.id, line.line)
      return !this.isActive(pkg.id, line.line) && (!installed || compareBuilds(build, installed) > 0)
    })
    if (!wanted.length) return
    this.checkExpired(options)
    const sysdeps = new Set(wanted.flatMap(({ build }) => this.missing(build)))
    if (sysdeps.size && options.sysdeps === undefined) {
      throw new AppError('SYSDEP_MISSING', `This system does not have: ${[...sysdeps].map((d) => d.name).join(', ')}.`)
    }
    if (options.sysdeps) this.addSysdeps([...sysdeps])
    for (const { pkg, line, build } of wanted) {
      this.enqueue({ package: pkg.id, line: line.line, name: pkg.name, version: build.version, total: downloadSize(build) })
    }
    void this.work()
  }

  private addSysdeps(deps: CatalogSysdep[]): void {
    for (const d of deps) {
      if (!this.isActive(d.id, SYSDEP)) this.enqueue({ package: d.id, line: SYSDEP, name: d.name, version: '', total: 0 })
    }
  }

  private enqueue(what: Pick<Download, 'package' | 'line' | 'name' | 'version' | 'total'>): void {
    const rest = this.list.filter((d) => d.package !== what.package || d.line !== what.line)
    const id = `${what.package}-${++this.count}`
    this.setDownloads([...rest, { ...what, id, state: 'waiting', phase: 'download', bytes: 0, error: null }])
  }

  private isActive(pkg: string, line: string): boolean {
    return this.list.some((d) => d.package === pkg && d.line === line && isActive(d))
  }

  private checkExpired(options: InstallOptions): void {
    if (this.status.expired && !options.allow_expired) {
      throw new AppError('CATALOG_EXPIRED', 'The catalog has expired. New downloads need a confirmation.')
    }
  }

  /** Stops a download. What it got stays on the disk, so a new start continues there (RT-5). */
  async cancel(id: string): Promise<void> {
    const d = this.list.find((x) => x.id === id)
    if (d?.state === 'waiting') this.remove(id)
    if (d?.state !== 'running') return
    this.cancelling = id
    await this.cancelTask(id)
  }

  /** Starts a failed download again. The user has confirmed it before. */
  retry(id: string): void {
    const d = this.list.find((x) => x.id === id && x.state === 'failed')
    if (d?.line === SYSDEP) this.installSysdep(d.package, { allow_expired: true })
    // `false`: the list has its own entry for a system dependency.
    else if (d) this.install(d.package, d.line, { allow_expired: true, sysdeps: false })
  }

  /** Removes the downloads that have ended from the list. */
  clear(): void {
    this.setDownloads(this.list.filter(isActive))
  }

  /** Deletes the parts of stopped downloads (APP-35). A new start of them begins at zero. */
  async clearCache(): Promise<void> {
    if (this.list.some(isActive)) throw new AppError('IN_USE', 'A download runs. Wait for its end, or cancel it.')
    await clearDownloads(this.o.data).catch((e: Error) => {
      throw new AppError('INVALID', `Webstack cannot delete a file of the download cache. ${e.message}`)
    })
  }

  /** Refuses if a project uses the line (RT-3). */
  async uninstall(pkg: string, line: string): Promise<void> {
    const builds = this.o.builds.all().filter((b) => b.package === pkg && b.line === line)
    const [first] = builds
    if (!first) return
    const name = `${first.name} ${line}`
    if (pkg === ROUTER) throw new AppError('IN_USE', `Webstack needs ${first.name}.`)
    const users = this.users(pkg, line).map((p) => p.name)
    if (users.length) throw new AppError('IN_USE', `These projects use ${name}: ${users.join(', ')}.`)
    // The data of an instance needs the program, also when no project uses the instance now.
    const instances = hasLine(pkg) || this.o.builds.newest(pkg)?.line === line ? this.o.services.using(pkg, line) : []
    if (instances.length) throw new AppError('IN_USE', `The service ${instances.map(instanceTitle)[0]} needs it. Delete the service first.`)
    const { php_line, node_line } = this.o.settings.get().defaults
    if ((pkg === 'php' && php_line === line) || (pkg === 'node' && node_line === line)) {
      throw new AppError('IN_USE', `${name} is the default for new projects.`)
    }
    if (this.isActive(pkg, line)) {
      throw new AppError('IN_USE', `A download of ${name} runs.`)
    }
    try {
      for (const b of builds) await this.removeBuild(b)
    } catch (e) {
      throw new AppError('COMPANION', (e as Error).message)
    } finally {
      await this.rescan()
    }
  }

  /** Downloads run one after the other. */
  private async work(): Promise<void> {
    if (this.busy) return
    this.busy = true
    const next = (): Download | undefined => this.list.find((d) => d.state === 'waiting')
    for (let d = next(); d; d = next()) await this.run(d)
    this.busy = false
  }

  private async run(d: Download): Promise<void> {
    try {
      const done = d.line === SYSDEP ? await this.runSysdep(d) : await this.runBuild(d)
      if (!done) this.remove(d.id)
    } catch (e) {
      this.update(d.id, { state: 'failed', error: (e as Error).message })
    }
  }

  private async runBuild({ id, package: pkg, line }: Download): Promise<boolean> {
    // The catalog can be newer than at the time of the click.
    const { build } = this.find(pkg, line)
    this.update(id, { state: 'running', version: build.version, total: downloadSize(build) })
    await this.checkSpace(build)
    const params: DownloadStart = { task: id, package: pkg, version: build.version, revision: build.revision }
    if (!(await this.runTask(id, 'download.start', params))) return false
    await this.rescan()
    this.update(id, { state: 'done' })
    await this.activate(pkg, line)
    for (const p of pkg === ROUTER ? this.o.projects.all() : this.users(pkg, line)) this.o.runner.found(p.id, 'build')
    return true
  }

  private async runSysdep({ id, package: sysdep }: Download): Promise<boolean> {
    this.update(id, { state: 'running' })
    const params: SysdepInstall = { task: id, id: sysdep }
    const ended = await this.runTask(id, 'sysdep.install', params)
    await this.checkSysdeps()
    this.changed()
    if (!ended) {
      if (this.cancelling === id) return false
      throw new Error('You closed the dialog of Windows, so this software is not installed.')
    }
    const { ok, version } = this.sysdep(this.findSysdep(sysdep))
    // Windows cannot replace a file that a program uses.
    if (!ok) throw new Error(`The installer has ended, but the installed version is ${version ?? 'not found'}. Restart the computer, then check again.`)
    this.update(id, { state: 'done' })
    return true
  }

  /** Waits for the end of a companion task. Returns false if the user cancelled it. */
  private async runTask(id: string, method: string, params: DownloadStart | SysdepInstall): Promise<boolean> {
    const done = new Promise<TaskDoneEvent>((resolve) => (this.task = { id, resolve }))
    try {
      if (this.cancelling === id) return false
      await this.o.companion.call(method, params)
      // The companion did not know the task yet.
      if (this.cancelling === id) await this.cancelTask(id)
      const result = await done
      if (!result.ok && result.error?.data.code !== 'CANCELLED') throw new Error(result.error?.message)
      return result.ok
    } finally {
      this.task = null
    }
  }

  private async cancelTask(task: string): Promise<void> {
    // An error means that the task has not started or has ended.
    await this.o.companion.call('task.cancel', { task }).catch(() => undefined)
  }

  private async checkSpace(build: CatalogBuild): Promise<void> {
    const needed = build.artifacts.reduce((n, a) => n + a.size + (a.unpacked_size ?? 0), 0)
    const free = await (this.o.freeSpace ?? (() => freeSpace(this.o.data.path)))()
    const mb = (n: number): string => `${Math.ceil(n / 1e6)} MB`
    if (free < needed) throw new Error(`The disk has not enough free space: ${mb(needed)} needed, ${mb(free)} free.`)
  }

  /** Makes running projects use the new build, then removes the old one. */
  private async activate(pkg: string, line: string): Promise<void> {
    if (pkg === ROUTER) await this.o.router.restart()
    else {
      // A project that is up can wait for a new service.
      const projects = serviceOf(pkg) ? this.users(pkg, line).filter((p) => this.o.runner.status(p.id).state !== 'stopped') : this.running(pkg, line)
      await this.o.services.updated(pkg, line)
      await Promise.allSettled(projects.map((p) => this.o.runner.apply(p.id)))
    }
    await this.prune()
  }

  /** Removes builds that a newer build of the same line replaces. A project can pin an exact build (RT-2). */
  private async prune(): Promise<void> {
    const pinned = new Set(this.o.projects.all().map((p) => p.php?.build))
    const old = this.o.builds.all().filter((b) => {
      return b !== this.o.builds.newest(b.package, b.line) && !(b.package === 'php' && pinned.has(exactBuild(b)))
    })
    for (const b of old) {
      // A process can still use the build. Then the next start removes it.
      await this.removeBuild(b).catch((e: Error) => console.log(`old build stays: ${e.message}`))
    }
    if (old.length) await this.rescan()
  }

  private async removeBuild(b: InstalledBuild): Promise<void> {
    const params: BuildRemove = { package: b.package, version: b.version, revision: b.revision }
    await this.o.companion.call('build.remove', params)
  }

  private async rescan(): Promise<void> {
    await this.o.builds.scan()
    this.changed()
    this.o.services.buildsChanged()
    // Before the old builds go.
    await this.o.shims.update()
  }

  private onProgress({ task, phase, bytes, total }: TaskProgressEvent): void {
    if (this.task?.id === task) this.update(task, { phase, bytes, total })
  }

  private onDone(done: TaskDoneEvent): void {
    if (this.task?.id === done.task) this.task.resolve(done)
  }

  private onExit(): void {
    const { task } = this
    const data = { code: 'SHUTTING_DOWN' as const }
    task?.resolve({ task: task.id, ok: false, error: { code: -32000, message: 'The companion stopped.', data } })
  }

  private changed(): void {
    this.emit('change', this.view())
  }

  private setDownloads(list: Download[]): void {
    this.list = list
    this.emit('downloads', list)
  }

  private update(id: string, patch: Partial<Download>): void {
    this.setDownloads(this.list.map((d) => (d.id === id ? { ...d, ...patch } : d)))
  }

  private remove(id: string): void {
    this.setDownloads(this.list.filter((d) => d.id !== id))
  }
}

/** Projects have a line for these. For the other packages, all projects use the newest installed line. */
const hasLine = (pkg: string): boolean => {
  const service = serviceOf(pkg)
  return pkg === 'php' || pkg === 'node' || isTool(pkg) || (service !== null && isDatabase(service))
}

const downloadSize = (build: CatalogBuild): number => build.artifacts.reduce((n, a) => n + a.size, 0)
