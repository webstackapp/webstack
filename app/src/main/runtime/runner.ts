// Starts and stops projects (functional spec 5.4, architecture.md 6.4).
//
// The companion runs the processes. This class decides what must run, writes
// the config, and keeps the state that the UI shows. Work on one project runs
// one step after the other. Projects do not wait for each other (PRJ-34).
import { EventEmitter } from 'node:events'
import { mkdir, stat } from 'node:fs/promises'
import { join, normalize, relative } from 'node:path'
import { activeCustomExtensions, proxyCommand, type PhpExtensionState, type Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { PortCheckResult } from '@shared/rpc/PortCheckResult'
import type { ProcRunResult } from '@shared/rpc/ProcRunResult'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import type { ConfigError, PartStatus, ProjectState, ProjectStatus } from '@shared/status'
import type { Builds } from '../builds'
import { activeExtensions, type PhpBuild } from '../config/php'
import type { PhpAddress, TlsPort } from '../config/types'
import { missingInclude, onlyAddressDenied, parseConfigError, phpLoadErrors, phpSyntaxError } from '../config/user-files'
import { logLimits } from '../logs/limits'
import { checkLocal } from '../projects/local-folder'
import type { ProjectRegistry } from '../projects/registry'
import type { ClientPrograms } from '../services/clients'
import type { MailTarget } from '../services/services'
import type { DataFolder } from '../storage/data-folder'
import type { SettingsStore } from '../storage/settings'
import type { BlockedMail, MailBlock } from './blocked-mail'
import { projectEnv, proxyEnv } from './env'
import { Commands, type CommandsOptions } from './commands'
import { Environments } from './environment'
import { fingerprint, makeFolders, projectCert, restore, rotate, socketFolder, socketPath, whyStopped, writeChanged } from './files'
import { planProject, type Part, type Plan } from './plan'
import { createFile, createUserFiles, keepManualFile, readUserFiles, watchFolders } from './user-files'

/** The part of `CompanionClient` that the runner uses. */
export interface Companion {
  call<T>(method: string, params?: unknown): Promise<T>
  on(event: 'event', fn: (method: string, params: unknown) => void): unknown
  on(event: 'exit', fn: () => void): unknown
}

/** The part of `Router` that the runner uses. */
export interface Routes {
  ports(): { http: number; https: number }
  startProject(id: string): Promise<void>
  addProject(id: string, tls: number | null, ipv6: ReadonlySet<string>): Promise<void>
  removeProject(id: string): Promise<void>
  /** Reads the ports and the addresses of the processes again. */
  sync(): Promise<void>
}

/** What makes the programs of a project trust the local CA (TLS-20, TLS-21). */
export interface Trust {
  /** CA bundle for PHP. */
  cafile: string | null
  env: Record<string, string>
}

/** The part of `System` that the runner uses. */
export interface Hosts {
  addProject(id: string): Promise<void>
  removeProject(id: string): Promise<void>
}

/** The part of `Services` that the runner uses. */
export interface ProjectServices {
  startProject(id: string): Promise<void>
  stopProject(id: string): void
  parts(id: string): PartStatus[]
  mail(project: Project): MailTarget | null
  clients(project: Project, dir: string): ClientPrograms
}

export interface RunnerOptions {
  services: ProjectServices
  blockedMail: BlockedMail
  routes: Routes
  trust: (php: PhpBuild | null) => Promise<Trust>
  hosts: Hosts
  companion: Companion
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  builds: Builds
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Tests without real programs replace it. */
  watch?: typeof watchFolders
  accepts?: CommandsOptions['accepts']
}

interface Running {
  state: ProjectState
  plan: Plan | null
  /** The processes of the project can run. */
  commands: boolean
  /** The parts that the companion runs, by process ID. */
  parts: Map<string, PartStatus>
  /** Parts that ended for good. A change of the settings starts them again. */
  dead: Set<string>
  problem: string | null
  /** The project did not start, because this is missing. */
  missing: 'build' | 'folder' | null
  configError: ConfigError | null
  warning: string | null
  /** Changed settings are on their way to the running parts. */
  applying: boolean
  /** The programs need a long time to start. */
  slow: boolean
  slowTimer: NodeJS.Timeout | undefined
  /** Stops the watch on the files of the user. */
  unwatch: (() => void) | null
  watched: string
  /** Ports that are reserved for the project. */
  port: number | null
  extra: ExtraPorts
}

/** Internal ports that the project file does not have. */
interface ExtraPorts {
  /** `php-cgi` workers (Windows). */
  php: number[]
  /** Apache, for HTTPS requests. */
  tls: number | null
}

/** Usually, all programs of a project start in a few seconds. */
const SLOW_MS = 10_000

const portList = ({ php, tls }: ExtraPorts): number[] => (tls === null ? php : [...php, tls])

interface Planned {
  plan: Plan
  extra: ExtraPorts
}

const STOPPED = (): Running => ({
  state: 'stopped', plan: null, commands: false, parts: new Map(), dead: new Set(), problem: null, missing: null, configError: null, warning: null, applying: false, slow: false, slowTimer: undefined,
  unwatch: null, watched: '', port: null, extra: { php: [], tls: null },
})

/** What a check of the config found. */
interface Invalid {
  server: ConfigError | null
  php: ConfigError | null
}

/** `stop`: the user stops a project. A quit and a crash do not send it. */
export class ProjectRunner extends EventEmitter<{ status: [ProjectStatus]; stop: [id: string] }> {
  private readonly runs = new Map<string, Running>()
  private readonly queues = new Map<string, Promise<unknown>>()
  /** Called with the next state of a process that ends a wait. */
  private readonly waiting = new Map<string, () => void>()
  /** The last work of a project is this start. */
  private readonly starts = new Map<string, Promise<void>>()
  /** End the wait for the process of proxy mode. It can take a minute, and other work must not wait for it. */
  private readonly stopWaits = new Map<string, () => void>()
  /** Ports that a project uses or is about to use. */
  private readonly ports = new Set<number>()
  private readonly platform: NodeJS.Platform
  private readonly env: Record<string, string>
  readonly environments: Environments
  /** The processes and tasks. */
  readonly commands: Commands

  constructor(private readonly o: RunnerOptions) {
    super()
    this.platform = o.platform ?? process.platform
    this.env = projectEnv(o.env ?? process.env, this.platform)
    this.environments = new Environments({ ...o, platform: this.platform, mail: (project) => this.mail(project), clients: (project, dir) => o.services.clients(project, dir), trust: (project) => this.trust(project) })
    this.commands = new Commands({ ...o, environments: this.environments, platform: this.platform, env: this.env, proxy: proxyEnv(o.env ?? process.env), reserved: () => this.ports })
    this.commands.on('change', (id) => {
      const run = this.runs.get(id)
      if (run && (run.state === 'running' || run.state === 'degraded')) this.settle(id, run)
      else this.changed(id)
    })
    this.commands.on('target', (id, command) => {
      const project = this.o.projects.get(id)
      const used = proxyCommand(project)?.id === command || project.web.proxy_routes.some((r) => r.command === command)
      const state = this.runs.get(id)?.state
      void this.o.routes.sync()
      // The start of a project in proxy mode uses the new target itself.
      if (used && (state === 'running' || state === 'degraded' || (state === 'starting' && project.mode !== 'proxy'))) void this.apply(id)
    })
    o.blockedMail.on('change', (id) => this.changed(id))
    o.companion.on('event', (method, params) => {
      if (method === 'proc.state') this.onState(params as ProcStateEvent)
    })
    o.companion.on('exit', () => this.onCompanionExit())
  }

  status(id: string): ProjectStatus {
    const run = this.runs.get(id)
    const up = run !== undefined && run.state !== 'stopped'
    return {
      id, state: run?.state ?? 'stopped', parts: [...(up ? this.o.services.parts(id) : []), ...(run?.parts.values() ?? []), ...this.commands.parts(id)],
      commands: this.commands.statuses(id),
      problem: run?.problem ?? null, config_error: run?.configError ?? null,
      warning: run?.warning ?? null,
      applying: run?.applying ?? false,
      slow: run?.slow ?? false,
      mail_blocked: this.o.blockedMail.has(id),
    }
  }

  statuses(): ProjectStatus[] {
    return this.o.projects.all().map((p) => this.status(p.id))
  }

  /** The extensions of the installed PHP build, null if there is none (PHP-6). */
  extensions(id: string): PhpExtensionState[] | null {
    const project = this.o.projects.get(id)
    const build = project.php ? this.o.builds.php(project.php.line, project.php.build) : null
    if (!build) return null
    const active = new Set(activeExtensions(project, build))
    return build.extensions.map((e) => ({ name: e.name, always: e.type === 'builtin', on: e.type === 'builtin' || active.has(e) }))
  }

  /** Starts a project. Does nothing if it is up. A degraded project starts its missing parts. */
  start(id: string): Promise<void> {
    const running = this.starts.get(id)
    if (running) return running
    const start = this.queue(id, () => this.doStart(id)).finally(() => {
      if (this.starts.get(id) === start) this.starts.delete(id)
    })
    this.starts.set(id, start)
    return start
  }

  stop(id: string): Promise<void> {
    this.emit('stop', id)
    return this.queue(id, () => this.doStop(id))
  }

  restart(id: string): Promise<void> {
    return this.queue(id, async () => {
      // The databases continue to run.
      await this.doStop(id, true)
      await this.doStart(id)
    })
  }

  /** A service of the project has a different state. */
  serviceChanged(id: string): void {
    const run = this.runs.get(id)
    if (run && ['running', 'degraded'].includes(run.state)) this.settle(id, run)
    else if (run && run.state !== 'stopped') this.changed(id)
  }

  /** The missing part is there now, so an old message about it is not correct. */
  found(id: string, part: 'build' | 'folder'): void {
    const run = this.runs.get(id)
    if (run?.state !== 'stopped' || run.missing !== part) return
    run.problem = null
    run.missing = null
    this.changed(id)
  }

  /** Applies changed settings to a project that is up. It restarts only what must restart (PHP-9). */
  apply(id: string): Promise<void> {
    return this.queue(id, () => this.doApply(id).then(() => undefined))
  }

  /**
   * "Validate and reload" (WEB-37). It also finds a change in a file that a
   * user file includes. Returns what is wrong in the config, or null.
   */
  validate(id: string): Promise<ConfigError | null> {
    return this.queue(id, async () => {
      const project = this.o.projects.get(id)
      const run = this.run(id)
      if (run.plan) {
        const failure = await this.doApply(id, true)
        if (failure && !run.configError) throw failure
      } else {
        const plan = await this.prepare(project, run)
        const invalid = await this.check(id, plan, { server: true, php: true })
        run.configError = invalid.server ?? invalid.php
        this.changed(id)
      }
      return run.configError
    })
  }

  /** What the app generates now for the project. A project that is up keeps its files. */
  preview(id: string): Promise<Plan> {
    return this.queue(id, () => this.prepare(this.o.projects.get(id), this.run(id)))
  }

  /** Takes over the server config, or returns to the generated config (WEB-32). */
  setManual(id: string, manual: boolean): Promise<Project> {
    return this.queue(id, async () => {
      const project = this.o.projects.get(id)
      if (project.server.manual === manual) return project
      if (manual) {
        await keepManualFile(this.o.data.projectUserConfig(id), project.server.type)
        // Makes the file. It fails before the change if the server is not installed.
        await this.prepare({ ...project, server: { ...project.server, manual } }, this.run(id))
      }
      const changed = await this.o.projects.update(id, { server: { manual } })
      await this.doApply(id)
      return changed
    })
  }

  /** Stops the project and removes it from the app. */
  remove(id: string): Promise<void> {
    return this.queue(id, async () => {
      await this.doStop(id)
      await this.commands.remove(id)
      await this.o.blockedMail.clear(id)
      await this.o.projects.remove(id)
      this.runs.delete(id)
    })
  }

  /** The user moved the project folder. */
  relocate(id: string, root: string): Promise<Project> {
    return this.queue(id, async () => {
      const project = await this.o.projects.relocate(id, root)
      await this.doApply(id)
      return project
    })
  }

  /** One project that does not start does not stop the others (PRJ-34, PRJ-37). */
  async startAll(ids = this.o.projects.all().map((p) => p.id)): Promise<void> {
    await Promise.allSettled(ids.map((id) => this.start(id)))
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.runs.keys()].map((id) => this.stop(id)))
  }

  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.starts.delete(id)
    this.stopWaits.get(id)?.()
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work, work)
    this.queues.set(id, run.catch(() => undefined))
    return run
  }

  private run(id: string): Running {
    let run = this.runs.get(id)
    if (!run) {
      run = STOPPED()
      this.runs.set(id, run)
    }
    return run
  }

  private changed(id: string): void {
    this.emit('status', this.status(id))
  }

  private async doStart(id: string): Promise<void> {
    this.o.projects.get(id)
    const run = this.run(id)
    if (run.state === 'running') return
    // A degraded project starts again from the beginning.
    if (run.state !== 'stopped') await this.doStop(id, true)
    run.state = 'starting'
    run.problem = null
    run.missing = null
    run.configError = null
    this.changed(id)
    // The start does not wait for the page of the router.
    void this.o.routes.startProject(id)
    try {
      await this.reservePort(id, run)
      let { plan, extra } = await this.plan(this.o.projects.get(id), run)
      run.extra = extra
      await this.o.hosts.addProject(id)
      this.expectPrograms(id, run)
      await this.o.services.startProject(id)
      // The process of the user can be slow for a different reason.
      this.programsStarted(run)
      if (await this.startApp(id, run)) ({ plan, extra } = await this.plan(this.o.projects.get(id), run))
      await this.write(plan)
      this.expectPrograms(id, run)
      const invalid = await this.check(id, plan, { server: true, php: true })
      for (const log of plan.ownLogs) await rotate(log, logLimits(this.o.settings.get()))
      run.plan = plan
      run.configError = invalid.server ?? invalid.php
      // The project stays up without the part that has a bad config, and says why (WEB-36).
      for (const part of plan.php) {
        if (invalid.php) this.refusePart(run, part, invalid.php)
        else await this.startPart(id, run, part)
      }
      // The start does not wait for them. In proxy mode, they have started before.
      if (!run.commands) void this.commands.startAuto(id)
      run.commands = true
      if (invalid.server) this.refusePart(run, plan.server, invalid.server)
      else await this.startPart(id, run, plan.server)
      this.programsStarted(run)
      await this.route(id)
      this.settle(id, run)
    } catch (e) {
      const message = (e as Error).message
      await this.doStop(id).catch(() => undefined)
      run.problem = message
      run.missing = !(e instanceof AppError) ? null : e.code === 'BUILD_MISSING' ? 'build' : e.code === 'FOLDER_MISSING' ? 'folder' : null
      this.changed(id)
      throw e
    }
  }

  /**
   * In proxy mode, a process answers the requests, so the project waits for it
   * (PRJ-32). Its port can change at the start.
   */
  private async startApp(id: string, run: Running): Promise<boolean> {
    const app = proxyCommand(this.o.projects.get(id))
    if (!app) return false
    await makeFolders(this.o.data.projectRun(id), this.o.data.projectLogs(id))
    const stop = new Promise<void>((resolve) => this.stopWaits.set(id, resolve))
    // The status of the process tells what is wrong.
    const started = this.commands.startAuto(id).then(() => this.commands.settled(id, app.id))
    run.commands = true
    await Promise.race([started, stop])
    this.stopWaits.delete(id)
    return true
  }

  /** Windows can check a new program for a long time before it runs, so the user gets an explanation. */
  private expectPrograms(id: string, run: Running): void {
    if (this.platform !== 'win32') return
    this.programsStarted(run)
    run.slowTimer = setTimeout(() => {
      run.slow = true
      this.changed(id)
    }, SLOW_MS).unref()
  }

  private programsStarted(run: Running): void {
    clearTimeout(run.slowTimer)
    run.slow = false
  }

  private route(id: string): Promise<void> {
    return this.o.routes.addProject(id, this.run(id).extra.tls, this.commands.ipv6(id))
  }

  /** `restart`: the project starts again at once. */
  private async doStop(id: string, restart = false): Promise<void> {
    const run = this.runs.get(id)
    if (!run || run.state === 'stopped') return
    run.state = 'stopping'
    this.changed(id)
    // The reverse of the start order (PRJ-33). Workers of one pool stop together.
    const { plan } = run
    await this.o.routes.removeProject(id)
    if (plan) await this.stopPart(run, plan.server)
    if (run.commands) await this.commands.stopProcesses(id)
    if (plan) {
      await Promise.all(plan.php.map((p) => this.stopPart(run, p)))
    }
    // They stop later than the project, because a database can need some seconds.
    if (!restart) this.o.services.stopProject(id)
    await this.o.hosts.removeProject(id)
    this.release(run)
    this.changed(id)
  }

  /** Nothing of the project runs. */
  private release(run: Running): void {
    this.unreserve([...portList(run.extra), run.port])
    run.unwatch?.()
    this.programsStarted(run)
    Object.assign(run, STOPPED())
  }

  private unreserve(ports: (number | null)[]): void {
    for (const port of ports) if (port !== null) this.ports.delete(port)
  }

  /** The new ports are not used. */
  private unreserveNew(run: Running, extra: ExtraPorts): void {
    const old = portList(run.extra)
    this.unreserve(portList(extra).filter((p) => !old.includes(p)))
  }

  /** With `force`, the server loads its config again also without a change. Returns why the change is not active. */
  private async doApply(id: string, force = false): Promise<Error | null> {
    if (this.runs.get(id)?.plan) await this.o.services.startProject(id).catch(() => undefined)
    const failure = await this.applyServers(id, force)
    // They can run while the project is stopped.
    void this.commands.apply(id, () => !['stopped', 'stopping'].includes(this.runs.get(id)?.state ?? 'stopped'))
    return failure
  }

  private async applyServers(id: string, force: boolean): Promise<Error | null> {
    const run = this.run(id)
    const before = run.plan
    if (!before) return null
    let failure: Error | null = null
    run.problem = null
    run.applying = true
    // It still has the config error, because the check can find the same one again.
    this.changed(id)
    run.configError = null
    // Reserved now, and not used if the new settings do not work.
    let unused: (number | null)[] = []
    const oldPort = run.port
    try {
      if (this.o.projects.get(id).server.port !== oldPort) {
        await this.reservePort(id, run)
        unused = [oldPort]
      }
      const { plan: after, extra } = await this.plan(this.o.projects.get(id), run)
      const content = (p: Part) => JSON.stringify([p.spec, p.files, p.user])
      const same = (a: Part | undefined, b: Part) => a !== undefined && content(a) === content(b)
      const stay = new Set(after.php.filter((p, i) => same(before.php[i], p) && !run.dead.has(p.spec.id)).map((p) => p.spec.id))
      const sameServer = same(before.server, after.server)

      const old = await this.write(after)
      this.expectPrograms(id, run)
      const invalid = await this.check(id, after, {
        server: force || !sameServer || run.dead.has(after.server.spec.id),
        php: force || stay.size < after.php.length,
      })
      run.configError = invalid.server ?? invalid.php
      if (run.configError) {
        // The last valid config keeps running (WEB-35).
        await restore(old)
        this.unreserveNew(run, extra)
        if (invalid.server) this.refuseAgain(run, before.server, invalid.server)
        if (invalid.php) for (const part of before.php) this.refuseAgain(run, part, invalid.php)
        throw new AppError('CONFIG_INVALID', invalid.server ? explainInvalid(after.server, invalid.server) : explainInvalid(after.php[0], invalid.php!))
      }
      run.plan = after
      const oldExtra = run.extra
      unused.push(...portList(oldExtra).filter((p) => !portList(extra).includes(p)))
      run.extra = extra

      await Promise.all(before.php.filter((p) => !stay.has(p.spec.id)).map((p) => this.stopPart(run, p)))
      for (const part of after.php) if (!stay.has(part.spec.id)) await this.startPart(id, run, part)

      const changed = JSON.stringify(before.server.spec) !== JSON.stringify(after.server.spec)
      if (changed || run.dead.has(after.server.spec.id)) {
        await this.stopPart(run, before.server)
        await this.startPart(id, run, after.server)
      } else if (force || !sameServer) {
        await this.call('proc.reload', { id: after.server.spec.id })
      }
      if (extra.tls !== oldExtra.tls) await this.route(id)
    } catch (e) {
      failure = e as Error
      if (run.plan === before && run.port !== oldPort) {
        unused = [run.port]
        run.port = oldPort
      }
      run.problem = `The new settings are not active. ${failure.message}`
    }
    this.unreserve(unused)
    this.programsStarted(run)
    run.applying = false
    this.settle(id, run)
    return failure
  }

  /** Writes the files of a project that does not run. */
  private async prepare(project: Project, run: Running): Promise<Plan> {
    const { plan, extra } = await this.plan(project, run)
    this.unreserveNew(run, extra)
    if (!run.plan) await this.write(plan)
    return plan
  }

  private async plan(project: Project, run: Running): Promise<Planned> {
    const { data, routes, builds } = this.o
    const { id } = project
    await checkLocal(project.root, this.platform)
    if (!(await stat(project.root).then((s) => s.isDirectory(), () => false))) {
      throw new AppError('FOLDER_MISSING', `The folder "${project.root}" does not exist.`)
    }
    const php = project.mode === 'php' ? await this.phpAddress(project, run) : null
    const trust = await this.trust(project)
    const userDir = data.projectUserConfig(id)
    await createUserFiles(userDir, project.server.type)
    // First the watch, then the read, so no change is lost.
    this.watch(id, run, [join(userDir, project.server.type), join(userDir, 'php')])
    const user = await readUserFiles(userDir, project.server)
    const cert = project.https === 'off' ? null : projectCert(data, id)
    const tls = cert && project.server.type === 'apache' && project.mode !== 'proxy' ? await this.tlsPort(cert, run) : null
    const plan = planProject({
      project,
      platform: this.platform,
      builds,
      configDir: data.projectConfig(id),
      userDir,
      user,
      runDir: data.projectRun(id),
      logDir: data.projectLogs(id),
      logs: logLimits(this.o.settings.get()),
      php,
      tls,
      router: routes.ports(),
      ipv6: this.commands.ipv6(id),
      cafile: trust.cafile,
      mail: this.mail(project),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      env: { ...this.env, ...trust.env },
    })
    const { manual } = plan
    if (manual && !(manual.file in user.server)) {
      await createFile(manual.file, manual.text)
      user.server[manual.file] = manual.text
    }
    return { plan, extra: { php: php && 'ports' in php ? php.ports : [], tls: tls?.port ?? null } }
  }

  /** Without Mailpit, `mail()` fails, so no mail leaves the computer by accident. */
  private mail(project: Project): MailTarget | MailBlock {
    return this.o.services.mail(project) ?? this.o.blockedMail.target(project.id)
  }

  private trust({ php }: Project): Promise<Trust> {
    return this.o.trust(php && this.o.builds.php(php.line, php.build))
  }

  /** Applies a change of a user file while the project is up (WEB-34). */
  private watch(id: string, run: Running, dirs: string[]): void {
    const key = JSON.stringify(dirs)
    if (run.state === 'stopped' || run.watched === key) return
    run.unwatch?.()
    run.unwatch = (this.o.watch ?? watchFolders)(dirs, () => void this.apply(id))
    run.watched = key
  }

  private async phpAddress(project: Project, run: Running): Promise<PhpAddress> {
    if (this.platform !== 'win32') {
      const uid = process.getuid?.() ?? 0
      const socket = socketPath({ run: this.o.data.run, name: `fpm-${project.id}`, env: process.env, uid })
      await socketFolder(socket, this.o.data.run, uid)
      return { socket }
    }
    const workers = project.php?.workers ?? 1
    const ports = run.extra.php.slice(0, workers)
    while (ports.length < workers) ports.push(await this.freePort())
    return { ports }
  }

  private async tlsPort(cert: { cert: string; key: string }, run: Running): Promise<TlsPort> {
    return { ...cert, port: run.extra.tls ?? (await this.freePort()), fingerprint: await fingerprint(cert.cert) }
  }

  /** A free internal port. It stays reserved until the project stops. */
  private async freePort(): Promise<number> {
    const { port_min, port_max } = this.o.settings.get().network
    const projects = this.o.projects.usedPorts()
    for (let port = port_min; port <= port_max; port++) {
      if (this.ports.has(port) || projects.has(port)) continue
      this.ports.add(port)
      if (await this.isFree(port)) return port
      this.ports.delete(port)
    }
    throw new AppError('NO_FREE_PORT', `All ports from ${port_min} to ${port_max} are in use.`)
  }

  private async isFree(port: number): Promise<boolean> {
    return (await this.call<PortCheckResult>('port.check', { host: '127.0.0.1', port })).free
  }

  /** The port is internal, so the project gets a new one if another program has it. */
  private async reservePort(id: string, run: Running): Promise<void> {
    const busy = new Set(this.ports)
    for (;;) {
      const { port } = this.o.projects.get(id).server
      if (!busy.has(port)) {
        this.ports.add(port)
        if (await this.isFree(port)) {
          run.port = port
          return
        }
        this.ports.delete(port)
        busy.add(port)
      }
      await this.o.projects.newPort(id, busy)
    }
  }

  private async write(plan: Plan): Promise<Map<string, string | null>> {
    for (const dir of plan.dirs) await mkdir(dir, { recursive: true, mode: 0o700 })
    return writeChanged(Object.assign({}, ...plan.php.map((p) => p.files), plan.server.files) as Record<string, string>)
  }

  /** Says what is wrong in the config. */
  private async check(id: string, plan: Plan, what: { server: boolean; php: boolean }): Promise<Invalid> {
    const [server, php] = await Promise.all([what.server ? this.checkServer(plan) : null, what.php ? this.checkPhp(id, plan) : null])
    if (!plan.phpTest) this.run(id).warning = null
    // On Windows, the servers show paths with forward slashes.
    for (const e of [server, php]) if (e?.file) e.file = normalize(e.file)
    if (what.server && !server) await this.keepValid(id, plan.server.user)
    if (what.php && !php && plan.php[0]) await this.keepValid(id, plan.php[0].user)
    return { server, php }
  }

  /** Keeps a copy of the user files that passed a check (EDT-5). */
  private async keepValid(id: string, user: Record<string, string>): Promise<void> {
    const { data } = this.o
    const copy = (file: string) => join(data.projectValidConfig(id), relative(data.projectUserConfig(id), file))
    await writeChanged(Object.fromEntries(Object.entries(user).map(([file, text]) => [copy(file), text])))
  }

  private async checkServer({ manual, server, test, type }: Plan): Promise<ConfigError | null> {
    if (manual) {
      const missing = missingInclude(type, server.user[manual.file] ?? '')
      if (missing) return { message: missing, file: manual.file, line: null }
    }
    const r = await this.call<ProcRunResult>('proc.run', test)
    if (r.exit_code === 0) return null
    if (r.timed_out) return { message: 'The check did not end in time.', file: null, line: null }
    const address = server.spec.ready?.tcp
    if (type === 'nginx' && address && onlyAddressDenied(r.stderr, address)) return null
    return parseConfigError(r.stderr || r.stdout)
  }

  private async checkPhp(id: string, { phpTest }: Plan): Promise<ConfigError | null> {
    if (!phpTest) return null
    const r = await this.call<ProcRunResult>('proc.run', phpTest)
    const output = `${r.stdout}\n${r.stderr}`
    const run = this.run(id)
    if (run.state !== 'stopped') run.warning = notLoaded(this.o.projects.get(id), output)
    return phpSyntaxError(output)
  }

  /** The part does not start, because its config is not valid. */
  private refusePart(run: Running, part: Part, error: ConfigError): void {
    const { id } = part.spec
    run.parts.set(id, { id, name: part.name, ok: false, detail: explainInvalid(part, error) })
    run.dead.add(id)
  }

  /** The config of a part that does not run is still not valid, but the reason can be new. */
  private refuseAgain(run: Running, part: Part, error: ConfigError): void {
    if (run.dead.has(part.spec.id)) this.refusePart(run, part, error)
  }

  /** Starts one process and waits until it is ready or ends. A failure makes the project degraded. */
  private async startPart(id: string, run: Running, part: Part): Promise<void> {
    const status: PartStatus = { id: part.spec.id, name: part.name, ok: false, detail: 'Starting' }
    run.parts.set(part.spec.id, status)
    run.dead.delete(part.spec.id)
    this.changed(id)
    const settled = this.wait(part.spec.id)
    try {
      await this.call('proc.start', part.spec)
      await settled
    } catch (e) {
      this.waiting.delete(part.spec.id)
      run.dead.add(part.spec.id)
      status.ended = true
      status.detail = (e as Error).message
    }
  }

  private async stopPart(run: Running, part: Part): Promise<void> {
    const { id } = part.spec
    if (run.dead.delete(id)) {
      run.parts.delete(id)
      return
    }
    const settled = this.wait(id)
    try {
      await this.call('proc.stop', { id })
      await settled
    } catch {
      // It has ended before, or the companion is gone.
      this.waiting.delete(id)
    }
    run.parts.delete(id)
  }

  /** Resolves at the next state that is not `starting` or `stopping`. */
  private wait(id: string): Promise<void> {
    return new Promise((resolve) => this.waiting.set(id, resolve))
  }

  private async call<T>(method: string, params: unknown): Promise<T> {
    try {
      return await this.o.companion.call<T>(method, params)
    } catch (e) {
      throw new AppError('COMPANION', (e as Error).message)
    }
  }

  private onState(ev: ProcStateEvent): void {
    const id = /^project:([^/]+)\//.exec(ev.id)?.[1]
    const run = id === undefined ? undefined : this.runs.get(id)
    const part = run?.parts.get(ev.id)
    if (!run || !part || id === undefined) return
    if (ev.state === 'starting' || ev.state === 'stopping') return
    part.ok = ev.state === 'ready' || (ev.state === 'running' && !ev.detail)
    part.detail = part.ok ? null : this.explain(run, ev)
    if (ev.state === 'exited' || ev.state === 'failed') {
      run.dead.add(ev.id)
      part.ended = true
    }
    const done = this.waiting.get(ev.id)
    if (done) {
      this.waiting.delete(ev.id)
      done()
    } else if (run.state === 'running' || run.state === 'degraded') {
      this.settle(id, run)
    }
  }

  private explain(run: Running, ev: ProcStateEvent): string {
    if (ev.state === 'running') return ev.detail ?? ''
    return whyStopped(ev, [...(run.plan?.php ?? []), ...(run.plan ? [run.plan.server] : [])].find((p) => p.spec.id === ev.id)?.spec)
  }

  /** Sets the state from the parts (PRJ-30). */
  private settle(id: string, run: Running): void {
    run.state = [...this.o.services.parts(id), ...run.parts.values(), ...this.commands.parts(id)].every((p) => p.ok) ? 'running' : 'degraded'
    this.changed(id)
  }

  /** The guards of the companion stop all processes when it ends. */
  private onCompanionExit(): void {
    for (const done of this.waiting.values()) done()
    this.waiting.clear()
    for (const [id, run] of this.runs) {
      if (run.state === 'stopped') continue
      this.release(run)
      run.problem = 'The companion stopped, so the project stopped too.'
      this.changed(id)
    }
  }
}

/** The extensions that the user wants and that PHP does not load (PHP-12). */
function notLoaded(project: Project, output: string): string | null {
  const active = new Set(activeCustomExtensions(project))
  const other = (project.php?.custom_extensions ?? []).filter((e) => e.on && !active.has(e))
    .map((e) => `PHP ${project.php?.line} does not load ${e.file}, because the file is for PHP ${e.line}.`)
  return [...other, ...phpLoadErrors(output)].join('\n') || null
}

function explainInvalid(part: Part | undefined, { message, file, line }: ConfigError): string {
  const where = file === null ? '' : ` (${file}${line === null ? '' : `, line ${line}`})`
  return `The ${part?.name.split(' ')[0]} config is not valid: ${message}${where}`
}
