// The processes and tasks of the projects (functional spec 11).
//
// A process runs with the project and is supervised. A task runs on demand
// and ends. The companion runs both. This class decides how they start, and
// keeps the state that the UI shows. Work on one command runs one step after
// the other. Commands do not wait for each other.
import { EventEmitter } from 'node:events'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { proxyCommand, type Project, type ProjectCommand } from '@shared/project'
import { AppError } from '@shared/result'
import type { PortCheckResult } from '@shared/rpc/PortCheckResult'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import { isLive, type CommandStatus, type PartStatus } from '@shared/status'
import { firstWord } from '@shared/tools'
import { projectUrl } from '@shared/urls'
import { logLimits } from '../logs/limits'
import { checkLocal } from '../projects/local-folder'
import type { ProjectRegistry } from '../projects/registry'
import { serverCommand } from '../projects/scripts'
import type { DataFolder } from '../storage/data-folder'
import { writeJson } from '../storage/json-file'
import type { SettingsStore } from '../storage/settings'
import { commandLog, commandProc, commandSpec } from './command-spec'
import type { Environments } from './environment'
import { blockedBuilds, missingNode, noteRestart, rotate, whyStopped } from './files'
import { portHolder, PortWait } from './port-wait'
import type { Companion } from './runner'

export interface CommandsOptions {
  companion: Companion
  data: DataFolder
  settings: Pick<SettingsStore, 'get'>
  projects: ProjectRegistry
  environments: Environments
  routes: { ports(): { http: number; https: number }; sync(): Promise<void> }
  /** Ports of the project servers that run. */
  reserved: () => ReadonlySet<number>
  platform: NodeJS.Platform
  /** Base environment of each process. */
  env: Record<string, string>
  /** The proxy variables of the system. */
  proxy: Record<string, string>
  /** Tests without real programs replace it. */
  accepts?: (host: string, port: number) => Promise<boolean>
}

interface Run {
  status: CommandStatus
  /** What the companion runs. Null until the start. */
  spec: ProcStart | null
  /** Its failure makes the project degraded. Not for a run before the last stop of the project. */
  counts: boolean
  /** The user or the app asked it to stop. */
  asked: boolean
  /** Ends the wait for the end of the process. */
  ended: (() => void) | null
  /** End the waits for the start of the process. */
  started: (() => void)[]
  /** It ended with an error, or soon after its start. So its next start must show that it works. */
  unstable: boolean
}

/** A different program uses the port that the user set. */
class PortTaken extends AppError {
  constructor(readonly port: number, message: string) {
    super('PORT_IN_USE', message)
  }
}

/** A process that runs for this time after a restart works. */
const STABLE_MS = 5000

/** The queue of a project that is not for one command. */
const SAVE = 'save:'

const NOT_RUN = (id: string): CommandStatus => ({ id, state: 'stopped', started: null, ended: null, exit_code: null, detail: null })

/** The last run of each command. It stays when the app ends (PROC-13). */
const lastRunsSchema = z.record(z.string(), z.object({ started: z.number(), ended: z.number(), exit_code: z.number().nullable(), failed: z.boolean() }))
type LastRuns = z.infer<typeof lastRunsSchema>

const newRun = (status: CommandStatus): Run => ({ status, spec: null, counts: false, asked: false, ended: null, started: [], unstable: false })

/** `target`: a process has a different port, or listens on a different address. */
export class Commands extends EventEmitter<{ change: [project: string]; target: [project: string, id: string] }> {
  /** By project, then by command. */
  private readonly runs = new Map<string, Map<string, Run>>()
  private readonly queues = new Map<string, Promise<unknown>>()
  /** The processes that listen only on `::1`, by project. */
  private readonly v6 = new Map<string, Set<string>>()
  /** The processes that a different program keeps from their port. */
  private readonly ports: PortWait

  constructor(private readonly o: CommandsOptions) {
    super()
    this.ports = new PortWait((host, port) => o.companion.call('port.check', { host, port }), () => ['127.0.0.1', '::1'])
    o.companion.on('event', (method, params) => {
      if (method === 'proc.state') this.onState(params as ProcStateEvent)
    })
    o.companion.on('exit', () => this.onCompanionExit())
  }

  /** Reads the results of the last runs. */
  async load(): Promise<void> {
    for (const { id: project } of this.o.projects.all()) {
      const text = await readFile(this.lastRuns(project), 'utf8').catch(() => '{}')
      let last: LastRuns = {}
      try {
        last = lastRunsSchema.parse(JSON.parse(text))
      } catch (e) {
        console.error(`${this.lastRuns(project)} is not valid: ${(e as Error).message}`)
      }
      for (const [id, { failed, ...run }] of Object.entries(last)) {
        this.of(project).set(id, newRun({ ...NOT_RUN(id), ...run, state: failed ? 'failed' : 'stopped' }))
      }
    }
  }

  statuses(project: string): CommandStatus[] {
    const runs = this.runs.get(project)
    return this.commands(project).map(({ id }) => runs?.get(id)?.status ?? NOT_RUN(id))
  }

  /**
   * The processes that must run now, as parts of the project (PRJ-30). A
   * process that has ended without an error is not one of them, unless the
   * project needs it for its requests.
   */
  parts(project: string): PartStatus[] {
    const app = proxyCommand(this.o.projects.get(project))?.id
    return this.commands(project).flatMap(({ id, kind, name }) => {
      const run = this.runs.get(project)?.get(id)
      if (kind !== 'process' || !run?.counts) return []
      const { state, detail } = run.status
      const part = { id: commandProc(project, id), name }
      if (state === 'stopped') return id === app ? [{ ...part, ok: false, ended: true, detail: 'Stopped' }] : []
      if (state === 'failed') return [{ ...part, ok: false, ended: true, detail }]
      if (state === 'starting') return [{ ...part, ok: id !== app, detail: 'Starting' }]
      // A process that runs has a detail only if it does not accept connections.
      return [{ ...part, ok: state === 'stopping' || (state === 'running' && !detail), detail }]
    })
  }

  /** The processes that listen only on `::1`. A process that starts later also changes this set. */
  ipv6(project: string): Set<string> {
    let set = this.v6.get(project)
    if (!set) this.v6.set(project, (set = new Set()))
    return set
  }

  /** Resolves when the process accepts connections, or when it is known that something is wrong. */
  async settled(project: string, id: string): Promise<void> {
    const run = this.runs.get(project)?.get(id)
    if (run?.status.state === 'starting') await new Promise<void>((resolve) => run.started.push(resolve))
  }

  /** Starts a process or a task. Does nothing if it runs. `allow`: allows the install scripts that pnpm blocked in the last run. */
  start(project: string, id: string, allow = false): Promise<void> {
    return this.queue(project, id, () => this.doStart(project, id, allow))
  }

  /** Runs a task and waits for its end. The result is false if it failed, or if the user cancelled it. */
  async run(project: string, id: string): Promise<boolean> {
    await this.start(project, id)
    return new Promise((resolve) => {
      const check = (changed: string): void => {
        const status = this.runs.get(project)?.get(id)?.status
        if (changed !== project || (status && isLive(status))) return
        this.off('change', check)
        resolve(status?.exit_code === 0)
      }
      this.on('change', check)
      check(project)
    })
  }

  /** Stops a process, or cancels a task. */
  stop(project: string, id: string): Promise<void> {
    return this.queue(project, id, () => this.doStop(project, id))
  }

  restart(project: string, id: string): Promise<void> {
    return this.queue(project, id, async () => {
      await this.doStop(project, id)
      await this.doStart(project, id)
    })
  }

  /** Starts the processes that run with the project (PRJ-31). The status tells which of them failed. */
  async startAuto(project: string): Promise<void> {
    await Promise.allSettled(this.auto(project).map((c) => this.start(project, c.id)))
  }

  private auto(project: string): ProjectCommand[] {
    const app = proxyCommand(this.o.projects.get(project))
    return this.commands(project).filter((c) => c.kind === 'process' && (c.autostart || c === app))
  }

  /** Stops the processes. Tasks continue, because they do not need the project to run. */
  async stopProcesses(project: string): Promise<void> {
    const tasks = new Set(this.commands(project).filter((c) => c.kind === 'task').map((c) => c.id))
    const runs = this.runs.get(project) ?? new Map<string, Run>()
    // A process that has failed is not a problem of a stopped project.
    for (const [id, run] of runs) if (!tasks.has(id)) run.counts = false
    await Promise.all([...runs.keys()].filter((id) => !tasks.has(id)).map((id) => this.stop(project, id)))
  }

  /** The user removes the project. */
  async remove(project: string): Promise<void> {
    await Promise.all([...(this.runs.get(project)?.keys() ?? [])].map((id) => this.stop(project, id)))
    this.runs.delete(project)
    this.v6.delete(project)
    // The caller deletes the folder of the file.
    await this.queue(project, SAVE, () => Promise.resolve())
  }

  /**
   * Restarts the processes that have different settings now. Tasks keep the
   * settings of their start. While the project is up, it also starts the
   * processes that are new.
   */
  async apply(project: string, up: () => boolean): Promise<void> {
    const commands = new Map(this.commands(project).map((c) => [c.id, c]))
    await Promise.allSettled(
      [...(this.runs.get(project)?.keys() ?? [])].map((id) =>
        this.queue(project, id, async () => {
          const run = this.runs.get(project)?.get(id)
          const command = commands.get(id)
          if (!command) {
            await this.doStop(project, id)
            await this.forget(project, id)
          } else if (command.kind === 'process' && run?.spec && isLive(run.status)) {
            const spec = await this.spec(this.o.projects.get(project), command)
            if (JSON.stringify(spec) === JSON.stringify(run.spec)) return
            await this.doStop(project, id)
            await this.doStart(project, id)
          } else if (this.ports.has(commandProc(project, id))) {
            // The user can have changed the port.
            await this.doStart(project, id)
          }
        }),
      ),
    )
    // The project can have stopped by now.
    if (!up()) return
    // The user can have stopped one of the others.
    const missing = this.auto(project).filter((c) => !this.runs.get(project)?.get(c.id)?.counts)
    await Promise.allSettled(missing.map((c) => this.start(project, c.id)))
  }

  /** Deletes the last run and the output of a command that is gone. A new command can get the same ID. */
  private async forget(project: string, id: string): Promise<void> {
    this.runs.get(project)?.delete(id)
    this.v6.get(project)?.delete(id)
    const dir = this.o.data.projectLogs(project)
    const log = commandLog(id)
    const files = (await readdir(dir).catch(() => [])).filter((f) => f === log || f.startsWith(`${log}.`))
    // On Windows, the companion can have the file open for a moment.
    await Promise.all(files.map((f) => rm(join(dir, f), { force: true, maxRetries: 5 }))).catch((e: Error) => console.error(e.message))
    await this.save(project)
  }

  private commands(project: string): readonly ProjectCommand[] {
    return this.o.projects.get(project).commands
  }

  private of(project: string): Map<string, Run> {
    let runs = this.runs.get(project)
    if (!runs) this.runs.set(project, (runs = new Map<string, Run>()))
    return runs
  }

  private queue<T>(project: string, id: string, work: () => Promise<T>): Promise<T> {
    const key = `${project}/${id}`
    const run = (this.queues.get(key) ?? Promise.resolve()).then(work, work)
    this.queues.set(key, run.catch(() => undefined))
    return run
  }

  private async doStart(projectId: string, id: string, allow = false): Promise<void> {
    const project = this.o.projects.get(projectId)
    const command = project.commands.find((c) => c.id === id)
    if (!command) throw new AppError('NOT_FOUND', `The project "${project.name}" has no command "${id}".`)
    const before = this.runs.get(projectId)?.get(id)
    if (before && isLive(before.status)) return
    this.ports.end(commandProc(projectId, id))
    const run: Run = { ...newRun({ ...NOT_RUN(id), state: 'starting', started: Date.now() }), counts: true }
    this.of(projectId).set(id, run)
    this.emit('change', projectId)
    try {
      const spec = command.serves_http ? await this.reservePort(projectId, id) : await this.spec(project, command)
      run.spec = spec
      const blocked = allow && before?.status.blocked
      if (blocked) spec.shell = `pnpm approve-builds ${blocked.join(' ')} && ${spec.shell}`
      // The log of a task has only its last run.
      if (command.kind === 'task' && spec.log) await rotate(spec.log.file, { ...logLimits(this.o.settings.get()), max_bytes: 1 })
      await this.o.companion.call('proc.start', spec)
    } catch (e) {
      const { message } = e as Error
      run.status = { ...run.status, state: 'failed', ended: Date.now(), detail: message }
      if (e instanceof PortTaken && command.kind === 'process') this.waitForPort(projectId, id, e.port, run)
      this.starts(run)
      this.emit('change', projectId)
      throw e instanceof AppError ? e : new AppError('COMPANION', message)
    }
  }

  /** Starts the process when its port is free, if the project still needs it. */
  private waitForPort(project: string, id: string, port: number, run: Run): void {
    this.ports.start(commandProc(project, id), [port], () => {
      const start = async (): Promise<void> => {
        if (run.counts && this.runs.get(project)?.get(id) === run) await this.doStart(project, id)
      }
      void this.queue(project, id, start).catch(() => undefined)
    })
  }

  private async doStop(project: string, id: string): Promise<void> {
    this.ports.end(commandProc(project, id))
    const run = this.runs.get(project)?.get(id)
    if (!run || !isLive(run.status)) return
    run.asked = true
    const ended = new Promise<void>((resolve) => (run.ended = resolve))
    try {
      await this.o.companion.call('proc.stop', { id: commandProc(project, id) })
      await ended
    } catch {
      // It has ended before, or the companion is gone.
    }
  }

  /** Gives the process a new port if another program has its port (architecture.md 8.3). */
  private async reservePort(projectId: string, id: string): Promise<ProcStart> {
    const busy = new Set(this.o.reserved())
    let changed = false
    for (;;) {
      const project = this.o.projects.get(projectId)
      const command = project.commands.find((c) => c.id === id)!
      const { port, fixed } = command.serves_http!
      const check = (host: string): Promise<PortCheckResult> => this.o.companion.call('port.check', { host, port })
      const used = busy.has(port) ? undefined : (await Promise.all(['127.0.0.1', '::1'].map(check))).find((r) => !r.free)
      if (!used && !busy.has(port)) {
        if (changed) this.emit('target', projectId, id)
        return this.spec(project, command)
      }
      if (fixed) {
        if (used?.denied) throw new AppError('PORT_IN_USE', `The system does not let "${command.name}" use the port ${port}.`)
        const by = portHolder(used)
        throw new PortTaken(port, `The port ${port} of "${command.name}" is in use by ${by}.${command.kind === 'process' ? ' The process starts when the port is free.' : ''}`)
      }
      busy.add(port)
      await this.o.projects.newCommandPort(projectId, id, busy)
      changed = true
    }
  }

  /** The process accepts connections now. */
  private async findAddress(project: string, id: string, port: number): Promise<void> {
    const check = this.o.accepts ?? accepts
    const v6 = !(await check('127.0.0.1', port)) && (await check('::1', port))
    const set = this.ipv6(project)
    if (set.has(id) !== v6) {
      if (v6) set.add(id)
      else set.delete(id)
      this.emit('target', project, id)
    }
    // The hostname of the process works when the start ends.
    await this.o.routes.sync()
  }

  private starts(run: Run): void {
    for (const resolve of run.started.splice(0)) resolve()
  }

  /** Also writes the files that the command needs. */
  private async spec(project: Project, command: ProjectCommand): Promise<ProcStart> {
    const { data, platform } = this.o
    const cwd = join(project.root, command.cwd)
    await checkLocal(cwd, platform)
    if (!(await stat(cwd).then((s) => s.isDirectory(), () => false))) {
      throw new AppError('FOLDER_MISSING', `The folder "${cwd}" does not exist.`)
    }
    const environment = await this.o.environments.project(project)
    const program = environment.programs.get(firstWord(command.cmd) ?? '')
    // The message can stay after the install, so it says what was wrong at the start.
    if (program?.argv.length === 0) throw new AppError('BUILD_MISSING', `${program.title} was not installed, so the command did not start.`)
    const logDir = data.projectLogs(project.id)
    const { http, https } = this.o.routes.ports()
    const own = command.serves_http?.hostname
    // An origin has no slash at its end.
    const devUrl = own ? projectUrl(project, own, { http_port: http, https_port: https }).slice(0, -1) : null
    const line = command.serves_http ? await serverCommand(command.cmd, cwd) : command.cmd
    return commandSpec({ project, command, line, platform, cwd, logDir, logs: logLimits(this.o.settings.get()), environment, base: this.o.env, proxy: this.o.proxy, devUrl })
  }

  private onState(ev: ProcStateEvent): void {
    const [, project, id] = /^project:([^/]+)\/command:(.+)$/.exec(ev.id) ?? []
    const run = project && id ? this.runs.get(project)?.get(id) : undefined
    if (!run || !project || !id) return
    const { status } = run
    switch (ev.state) {
      case 'starting':
      case 'running':
      case 'ready': {
        // The companion can start it again.
        const started = status.started ?? Date.now()
        const port = this.commands(project).find((c) => c.id === id)?.serves_http?.port
        const detail = ev.detail && port ? `It does not answer on port ${port}. If it uses a different port, add {port} to its command.` : (ev.detail ?? null)
        const next: CommandStatus = { ...status, started, state: ev.state === 'starting' ? 'starting' : 'running', ended: null, exit_code: null, detail }
        if (ev.state === 'ready' && port) {
          // It runs for the user when its requests find it. It can stop before that.
          void this.findAddress(project, id, port).then(() => {
            if (run.status !== status) return
            run.status = next
            this.starts(run)
            this.emit('change', project)
          })
          return
        }
        // It can end again at once. Then the state must not change each time.
        if (status.state === 'restarting' && run.unstable && !detail && ev.state !== 'ready') {
          const held = (run.status = { ...status, started })
          if (ev.state === 'running') {
            setTimeout(() => {
              if (run.status !== held) return
              run.status = next
              this.emit('change', project)
            }, STABLE_MS).unref()
          }
          break
        }
        run.status = next
        if (ev.state !== 'starting') this.starts(run)
        break
      }
      case 'stopping':
        run.status = { ...status, state: 'stopping' }
        break
      case 'backoff':
        this.starts(run)
        run.unstable = ev.exit_code !== 0 || Date.now() - (status.started ?? 0) < STABLE_MS
        run.status = { ...status, state: 'restarting', started: null, exit_code: ev.exit_code ?? null, detail: `${this.why(project, ev, run)} It starts again.` }
        if (run.spec?.log) noteRestart(run.spec.log.file, ev)
        break
      case 'exited':
      case 'failed': {
        this.starts(run)
        const failed = !run.asked && (ev.state === 'failed' || ev.exit_code !== 0)
        const blocked = failed && run.spec?.log ? blockedBuilds(run.spec.log.file) : []
        run.status = {
          ...status, state: failed ? 'failed' : 'stopped', ended: Date.now(),
          // Null after a stop: the code says nothing about the command.
          exit_code: run.asked ? null : (ev.exit_code ?? null),
          detail: blocked.length ? `pnpm blocked the install scripts of ${blocked.join(', ')}.` : failed ? this.why(project, ev, run) : null,
          ...(blocked.length && { blocked }),
        }
        void this.save(project).then(() => run.ended?.())
      }
    }
    this.emit('change', project)
  }

  private why(project: string, ev: ProcStateEvent, { spec }: Run): string {
    const name = this.o.projects.get(project).node ? null : missingNode(ev, spec, this.o.platform)
    if (!name) return whyStopped(ev, spec)
    return `The command needs "${name}", but the project has no Node version. To add one, open Settings > Node.`
  }

  private onCompanionExit(): void {
    this.ports.end()
    for (const [project, runs] of this.runs) {
      const live = [...runs.values()].filter((r) => isLive(r.status))
      for (const run of live) {
        run.status = { ...run.status, state: 'failed', ended: Date.now(), detail: 'The companion stopped, so the command stopped too.' }
        run.counts = false
        this.starts(run)
        run.ended?.()
      }
      if (live.length) this.emit('change', project)
    }
  }

  private lastRuns(project: string): string {
    return join(this.o.data.projectRun(project), 'commands.json')
  }

  private async save(project: string): Promise<void> {
    const last: LastRuns = {}
    for (const [id, { status }] of this.runs.get(project) ?? []) {
      const { started, ended, exit_code, state } = status
      if (started !== null && ended !== null) last[id] = { started, ended, exit_code, failed: state === 'failed' }
    }
    // The queue keeps the order of the writes.
    await this.queue(project, SAVE, () => writeJson(this.lastRuns(project), last)).catch((e: Error) => console.error(e.message))
  }
}

const accepts = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const end = (ok: boolean): void => {
      socket.destroy()
      resolve(ok)
    }
    const socket = connect({ host, port, timeout: 500 }, () => end(true))
    socket.once('error', () => end(false)).once('timeout', () => end(false))
  })
