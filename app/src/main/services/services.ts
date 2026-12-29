// Runs the service instances (functional spec 10, architecture.md 6.4).
//
// An instance runs while a project that uses it runs, or while the user wants
// it to run. The app writes the databases and accounts that a project needs at
// each start of the project, so a correction needs no separate step. Work on
// one instance runs one step after the other.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { PortCheckResult } from '@shared/rpc/PortCheckResult'
import type { ProcRun } from '@shared/rpc/ProcRun'
import type { ProcRunResult } from '@shared/rpc/ProcRunResult'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import {
  copyIn, DATABASE_NAME, hasLines, hasOldLogin, instanceName, instanceTitle, isDatabase, loginProblem, MAILPIT_WEB_PORT, SERVICE_NAMES,
  servicePackage, STANDARD_PORT, type Account, type AttachInput, type DatabaseService, type DatabaseView, type Drop, type Instance, type InstanceState,
  type InstanceView, type MoveTarget, type ServiceId, type ServicesView,
} from '@shared/service'
import type { PartStatus } from '@shared/status'
import type { Builds, ServiceBuild } from '../builds'
import { logLimits } from '../logs/limits'
import type { ProjectRegistry } from '../projects/registry'
import { baseEnv } from '../runtime/env'
import { socketFolder, socketPath, whyStopped, writeChanged } from '../runtime/files'
import { portHolder, PortWait } from '../runtime/port-wait'
import { explain } from '../system/system'
import type { Companion } from '../runtime/runner'
import { createFile } from '../runtime/user-files'
import type { DataFolder } from '../storage/data-folder'
import { folderSize } from '../storage/disk'
import type { SettingsStore } from '../storage/settings'
import { clientPrograms, type ClientPrograms } from './clients'
import { compress, prepareImport } from './dump'
import {
  accountSql, adminLogin, dropSql, dumpRun, importRun, instanceProc, isReserved, isSystemDatabase, LIST_SQL, MARIADB_AFTER, MARIADB_BEFORE,
  NEW_USER_FILE, planService, POSTGRES_SOCKET, restoreRun, sqlRun, START_MS, STOP_MS, userFileName, type EngineInput, type Login, type ServicePlan,
} from './engines'
import { newPassword, type InstanceStore } from './store'

export interface ServicesOptions {
  companion: Companion & { on(event: 'ready', fn: () => void): unknown }
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  instances: InstanceStore
  builds: Builds
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Tests that run at the same time do not use the standard ports. */
  portOffset?: number
}

interface Run {
  state: InstanceState
  detail: string | null
  /** The running projects that use it. */
  projects: Set<string>
  /** Those of them whose databases and account are not checked since their start. */
  unprepared: Set<string>
  /** Work that needs it for a moment, such as an export. */
  work: number
  /** The user started it. */
  manual: boolean
  /** The user stopped it, although projects use it. */
  stopped: boolean
  spec: ProcStart | null
  version: string | null
  /** Content of the user's file at the last start. */
  user: string | null
  restart: boolean
  /** Databases that the user made with a different program. */
  found: string[]
  size: number | null
  asked: boolean
  settled: (() => void) | null
  ended: (() => void) | null
}

const NEW_RUN = (): Run => ({
  state: 'stopped', detail: null, projects: new Set(), unprepared: new Set(), work: 0, manual: false, stopped: false, spec: null, version: null, user: null, restart: false,
  found: [], size: null, asked: false, settled: null, ended: null,
})

/** How PHP sends mail to Mailpit (SVC-41). */
export interface MailTarget {
  exe: string
  port: number
}

export class Services extends EventEmitter<{ change: [ServicesView] }> {
  private readonly runs = new Map<string, Run>()
  private readonly queues = new Map<string, Promise<unknown>>()
  /** What is wrong between a project and an instance. */
  private readonly problems = new Map<string, string>()
  /** Changes of the files run one after the other. */
  private changes: Promise<unknown> = Promise.resolve()
  /** The instances that a different program keeps from their port. */
  private readonly ports: PortWait
  private readonly platform: NodeJS.Platform
  private readonly env: Record<string, string>

  constructor(private readonly o: ServicesOptions) {
    super()
    this.platform = o.platform ?? process.platform
    this.env = baseEnv(o.env ?? process.env, this.platform)
    this.ports = new PortWait((host, port) => o.companion.call('port.check', { host, port }))
    o.companion.on('event', (method, params) => {
      if (method === 'proc.state') this.onState(params as ProcStateEvent)
    })
    o.companion.on('exit', () => this.onCompanionExit())
    o.companion.on('ready', () => this.startPinned())
    // The names of the projects are in the view.
    o.projects.on('change', () => this.changed())
  }

  // --- What the UI shows ---

  list(): ServicesView {
    const { instances } = this.o
    const views = instances.all().map((i) => this.view(i))
    return { instances: views.sort((a, b) => instanceName(a).localeCompare(instanceName(b), 'en', { numeric: true })), problems: instances.problems }
  }

  /** The same, with the size on the disk and the databases that other programs made. */
  async refresh(): Promise<ServicesView> {
    await Promise.all(
      this.o.instances.all().map(async (i) => {
        const run = this.run(i.id)
        run.size = await folderSize(this.o.data.instanceData(i.id))
        await this.checkFile(i.id)
        if (run.state === 'running' && isDatabase(i.service)) await this.queue(i.id, () => this.findDatabases(i)).catch(() => undefined)
      }),
    )
    this.changed()
    return this.list()
  }

  private view(i: Instance): InstanceView {
    const run = this.run(i.id)
    const users = this.users(i.id)
    const known = new Map<string, string | null>()
    for (const p of users) for (const db of accountOf(p, i.id)?.databases ?? []) known.set(db, p.id)
    for (const db of i.kept.flatMap((k) => k.databases)) known.set(db, null)
    for (const db of run.found) if (!known.has(db)) known.set(db, null)
    const databases: DatabaseView[] = [...known].map(([name, project]) => ({ name, project })).sort((a, b) => a.name.localeCompare(b.name))
    return {
      ...i, databases, state: run.state, detail: run.detail, projects: users.map((p) => p.id), size: run.size, restart: run.restart,
      left: this.isLeft(i), version: this.build(i)?.version ?? null, socket: this.socket(i),
    }
  }

  private changed(): void {
    this.emit('change', this.list())
  }

  /** The projects that use an instance. */
  users(id: string): Project[] {
    return this.o.projects.all().filter((p) => p.services.some((s) => s.instance === id))
  }

  /** The services as parts of a project that is up (PRJ-30). */
  parts(project: string): PartStatus[] {
    return this.o.projects.get(project).services.flatMap(({ instance: id }) => {
      const i = this.o.instances.find(id)
      if (!i) return [{ id: instanceProc(id), name: id, ok: false, detail: 'The file of this service is missing or not valid.' }]
      const { state, detail } = this.run(id)
      const problem = this.problems.get(`${project}/${id}`) ?? null
      const ok = state === 'running' && !detail && !problem
      if (state === 'stopped' && !this.build(i)) return [{ id: instanceProc(id), name: instanceTitle(i), ok, detail: 'Not installed' }]
      const ended = state === 'failed' || state === 'stopped'
      return [{ id: instanceProc(id), name: instanceTitle(i), ok, ...(ended && { ended }), detail: ok ? null : (problem ?? detail ?? { stopped: 'Stopped', starting: 'Starting', stopping: 'Stopping', running: null, failed: 'Failed' }[state]) }]
    })
  }

  /** The mail settings of a project that uses Mailpit. */
  mail(project: Project): MailTarget | null {
    for (const { instance } of project.services) {
      const i = this.o.instances.find(instance)
      const build = i?.service === 'mailpit' ? this.build(i) : null
      if (i && build) return { exe: build.server, port: i.port }
    }
    return null
  }

  /** The programs for the databases of a project (SVC-32). Their files go in the folder `dir`. */
  clients(project: Project, dir: string): ClientPrograms {
    return clientPrograms({ project, instance: (id) => this.o.instances.find(id), builds: this.o.builds, platform: this.platform, dir })
  }

  // --- Projects ---

  /** Starts the instances of a project and waits until they accept connections (PRJ-31). The status tells what is wrong. */
  async startProject(id: string): Promise<void> {
    const project = this.o.projects.get(id)
    const instances = project.services.flatMap((s) => this.o.instances.find(s.instance) ?? [])
    for (const i of instances) if (!this.build(i)) throw missing(i)
    await Promise.all(
      instances.map(async (i) => {
        const run = this.run(i.id)
        run.projects.add(id)
        run.unprepared.add(id)
        run.stopped = false
        await this.queue(i.id, () => this.settle(i.id)).catch(() => undefined)
      }),
    )
  }

  /** The project has stopped. Instances that nothing needs now stop too (SVC-13). */
  stopProject(id: string): void {
    for (const [instance, run] of this.runs) {
      run.unprepared.delete(id)
      if (run.projects.delete(id)) void this.queue(instance, () => this.settle(instance)).catch(() => undefined)
    }
  }

  /** Uses a service in a project. The caller applies the project after that (SVC-10, SVC-11, SVC-20). */
  attach(projectId: string, { service, line, dedicated, left, database }: AttachInput): Promise<Instance> {
    return this.exclusive(async () => {
      const project = this.o.projects.get(projectId)
      const problem = loginProblem(project, service, line)
      if (problem) throw new AppError('INVALID', problem)
      const owner = dedicated && service !== 'mailpit' ? projectId : null
      let found = this.existing(service, line, owner)
      if (found && project.services.some((s) => s.instance === found!.id)) throw new AppError('IN_USE', `The project uses ${instanceTitle(found)} already.`)
      if (left !== undefined) {
        if (found) throw new AppError('IN_USE', `The project has ${instanceTitle(found)} already.`)
        found = await this.o.instances.save({ ...this.leftBehind(left, service, line), project: projectId })
      }
      const instance = found ?? (await this.create(service, line, owner))
      let account: Account | null = null
      if (isDatabase(service)) {
        const kept = instance.kept.find((k) => database !== undefined && k.databases.includes(database))
        account = kept ?? this.newAccount(instance, projectId, database)
        if (kept) await this.o.instances.save({ ...instance, kept: instance.kept.filter((k) => k !== kept) })
      }
      await this.o.projects.setServices(projectId, [...project.services, { instance: instance.id, account }], service === 'redis' ? 'redis' : undefined)
      this.changed()
      return instance
    })
  }

  /** Makes the shared instance before a project needs it. */
  add(service: ServiceId, line: string): Promise<Instance> {
    return this.exclusive(async () => {
      const found = this.existing(service, line, null)
      if (found) throw new AppError('IN_USE', `${instanceTitle(found)} is already in the list.`)
      const instance = await this.create(service, line, null)
      this.changed()
      return instance
    })
  }

  /** The name that a new database of the project gets. */
  proposeDatabase(projectId: string, { service, line, dedicated, left }: AttachInput): string {
    const found = left === undefined ? this.existing(service, line, dedicated ? projectId : null) : this.o.instances.find(left)
    return freeName(projectId, found ? this.names(found) : new Set())
  }

  private existing(service: ServiceId, line: string, project: string | null): Instance | null {
    return this.o.instances.all().find((i) => i.service === service && (!hasLines(service) || i.line === line) && i.project === project) ?? null
  }

  /** A project whose file is not valid still has its services. */
  private isLeft({ project }: Instance): boolean {
    const { projects } = this.o
    return project !== null && !projects.all().some((p) => p.id === project) && !projects.problems().some((p) => basename(p.file) === `${project}.json`)
  }

  /** An instance that was only for a project which the user removed since then. */
  private leftBehind(id: string, service: ServiceId, line: string): Instance {
    const i = this.o.instances.get(id)
    if (i.service !== service || (hasLines(service) && i.line !== line)) throw new AppError('INVALID', `${instanceTitle(i)} is a different service.`)
    if (!this.isLeft(i)) throw new AppError('IN_USE', `${instanceTitle(i)} belongs to a different project.`)
    return i
  }

  /** The names of the accounts of an instance. */
  private accounts(i: Instance): Set<string> {
    return new Set([...i.kept, ...this.users(i.id).flatMap((p) => accountOf(p, i.id) ?? [])].map((a) => a.user))
  }

  private newAccount(instance: Instance, projectId: string, database: string | undefined): Account {
    const used = this.names(instance)
    if (database !== undefined) this.checkName(instance, database)
    return { databases: [database ?? freeName(projectId, used)], user: freeName(projectId, this.accounts(instance), 32), password: newPassword() }
  }

  /** The databases of an instance. */
  private names(i: Instance): Set<string> {
    return new Set(this.view(i).databases.map((d) => d.name))
  }

  private checkName(i: Instance, name: string): void {
    if (!DATABASE_NAME.test(name)) throw new AppError('INVALID', `"${name}" is not a valid name. Use only a to z, 0 to 9, "_" and "-".`)
    if (isReserved(name)) throw new AppError('INVALID', `${SERVICE_NAMES[i.service]} uses the name "${name}" itself.`)
    if (this.names(i).has(name)) throw new AppError('IN_USE', `${instanceTitle(i)} has a database "${name}" already.`)
  }

  /** Removes a service from a project (SVC-24). Databases that are not in `drop` stay in the instance. */
  async detach(projectId: string, id: string, drop: Drop): Promise<void> {
    const own = this.o.instances.find(id)?.project === projectId
    if (drop === 'instance' && !own) throw new AppError('INVALID', 'Other projects can use this service.')
    await this.leave(projectId, id, drop === 'instance' ? [] : drop)
    if (drop === 'instance') await this.delete(id, instanceName(this.o.instances.get(id)))
  }

  private leave(projectId: string, id: string, drop: string[]): Promise<void> {
    return this.exclusive(async () => {
      const project = this.o.projects.get(projectId)
      const account = accountOf(project, id)
      const instance = this.o.instances.find(id)
      if (instance && account) {
        const all = account.databases
        const deleted = all.filter((db) => drop.includes(db))
        const stay = all.filter((db) => !drop.includes(db))
        if (deleted.length) await this.drop(instance, deleted, stay.length ? null : account.user)
        if (stay.length) await this.o.instances.save({ ...instance, kept: [...instance.kept, { ...account, databases: stay }] })
      }
      await this.o.projects.setServices(projectId, project.services.filter((s) => s.instance !== id))
      this.problems.delete(`${projectId}/${id}`)
      const run = this.run(id)
      run.unprepared.delete(projectId)
      if (run.projects.delete(projectId)) void this.queue(id, () => this.settle(id)).catch(() => undefined)
      this.changed()
    })
  }

  /** One more database for a project (SVC-21), with the same account. */
  addDatabase(projectId: string, id: string, name: string): Promise<void> {
    return this.exclusive(async () => {
      const instance = this.o.instances.get(id)
      const project = this.o.projects.get(projectId)
      const account = accountOf(project, id)
      if (!account) throw new AppError('INVALID', `The project has no account in ${instanceTitle(instance)}.`)
      this.checkName(instance, name)
      const services = project.services.map((s) => (s.instance === id ? { ...s, account: { ...account, databases: [...account.databases, name] } } : s))
      await this.o.projects.setServices(projectId, services)
      // It must be correct now, also when the project does not run.
      await this.use(id, () => this.prepare(projectId, instance, true)).catch(async (e: Error) => {
        await this.o.projects.setServices(projectId, project.services)
        throw e
      })
      this.changed()
    })
  }

  /** Deletes a database (SVC-30). */
  dropDatabase(id: string, name: string): Promise<void> {
    return this.exclusive(async () => {
      const instance = this.o.instances.get(id)
      const project = this.users(id).find((p) => accountOf(p, id)?.databases.includes(name))
      const without = (a: Account): Account => ({ ...a, databases: a.databases.filter((db) => db !== name) })
      if (project) {
        await this.drop(instance, [name], null)
        await this.o.projects.setServices(project.id, project.services.map((s) => (s.instance === id && s.account ? { ...s, account: without(s.account) } : s)))
      } else {
        const kept = instance.kept.find((k) => k.databases.includes(name))
        await this.drop(instance, [name], kept?.databases.length === 1 ? kept.user : null)
        await this.o.instances.save({ ...instance, kept: instance.kept.map(without).filter((k) => k.databases.length) })
      }
      this.changed()
    })
  }

  private async drop(i: Instance, databases: string[], user: string | null): Promise<void> {
    // There is nothing to delete if the instance never ran.
    if (!(await exists(this.o.data.instanceData(i.id)))) return
    await this.use(i.id, async () => {
      await this.sql(i, adminLogin(i), dropSql(i.service as DatabaseService, databases, user))
      const run = this.run(i.id)
      run.found = run.found.filter((db) => !databases.includes(db))
    })
  }

  // --- Import and export (SVC-30) ---

  async importFile(id: string, database: string, file: string): Promise<void> {
    const i = this.database(id, database)
    await this.use(id, async () => {
      const owner = this.owner(id, database)
      if (owner.project) await this.prepare(owner.project, i, true)
      await this.load(i, owner.account ? { user: owner.account.user, password: owner.account.password, database } : adminLogin(i, database), file)
    })
  }

  private async load(i: Instance, login: Login, file: string): Promise<void> {
    const target = this.temporary(i, 'sql')
    try {
      const { kind } = await prepareImport(i.service as DatabaseService, file, target, randomBytes(16).toString('hex'))
      const input = this.input(i)
      await this.exec(kind === 'restore' ? restoreRun(input, login, file) : importRun(input, login, target))
    } finally {
      await rm(target, { force: true })
    }
  }

  /** Writes the database to a file. A name that ends in `.gz` gives a compressed file. */
  async exportFile(id: string, database: string, file: string): Promise<void> {
    const i = this.database(id, database)
    await this.use(id, async () => {
      const owner = this.owner(id, database)
      if (owner.project) await this.prepare(owner.project, i, true)
      const zip = file.endsWith('.gz')
      // The old file stays until the new one is complete.
      const target = zip ? this.temporary(i, 'sql') : `${file}.part`
      try {
        // Only the user can read the data.
        await writeFile(target, '', { mode: 0o600 })
        await this.exec(dumpRun(this.input(i), adminLogin(i, database), target))
        if (zip) await compress(target, `${file}.part`)
        await rename(`${file}.part`, file)
      } catch (e) {
        await rm(`${file}.part`, { force: true })
        throw e instanceof AppError ? e : new AppError('INVALID', `The file cannot be written: ${(e as Error).message}`)
      } finally {
        if (zip) await rm(target, { force: true })
      }
    })
  }

  private database(id: string, name: string): Instance {
    const i = this.o.instances.get(id)
    if (!isDatabase(i.service) || !this.names(i).has(name)) throw new AppError('NOT_FOUND', `${instanceTitle(i)} has no database "${name}".`)
    return i
  }

  /** How to log in to a database from a different program. */
  login(id: string, database: string): { instance: Instance; account: Account | null } {
    return { instance: this.database(id, database), account: this.owner(id, database).account }
  }

  /** The project and the account of a database. */
  private owner(id: string, database: string): { project: string | null; account: Account | null } {
    for (const p of this.users(id)) {
      const account = accountOf(p, id)
      if (account?.databases.includes(database)) return { project: p.id, account }
    }
    return { project: null, account: this.o.instances.get(id).kept.find((k) => k.databases.includes(database)) ?? null }
  }

  private temporary(i: Instance, ending: string): string {
    return join(this.o.data.instanceRun(i.id), 'tmp', `${randomBytes(6).toString('hex')}.${ending}`)
  }

  // --- Move to a different instance (SVC-33) ---

  /**
   * Copies the databases of a project to a different instance of the same
   * service, which the project uses after that. The old databases stay, as
   * databases that no project uses. If a step fails, nothing changes.
   */
  move(projectId: string, id: string, { line, dedicated }: MoveTarget): Promise<Instance> {
    return this.exclusive(async () => {
      const project = this.o.projects.get(projectId)
      const from = this.o.instances.get(id)
      const account = accountOf(project, id)
      if (!account?.databases.length) throw new AppError('INVALID', `The project has no database in ${instanceTitle(from)}.`)
      const problem = loginProblem(project, from.service, line)
      if (problem) throw new AppError('INVALID', problem)
      const found = this.existing(from.service, line, dedicated ? projectId : null)
      if (found && project.services.some((s) => s.instance === found.id)) throw new AppError('IN_USE', `The project uses ${instanceTitle(found)} already.`)
      const to = found ?? (await this.create(from.service, line, dedicated ? projectId : null))
      const accounts = this.accounts(to)
      const copy = { ...account, user: accounts.has(account.user) ? freeName(projectId, accounts, 32) : account.user }
      let made = false
      try {
        await this.use(id, () =>
          this.use(to.id, async () => {
            await this.prepare(projectId, from, true)
            // A different program can have made a database with the same name.
            await this.findDatabases(to)
            for (const db of copy.databases) this.checkName(to, db)
            made = true
            await this.writeAccount(project, to, copy)
            for (const db of copy.databases) await this.copyDatabase(from, to, copy, db)
            await this.swap(project, [from, account], [to, copy])
          }),
        )
      } catch (e) {
        if (!found) await this.remove(to.id)
        else if (made) await this.drop(to, copy.databases, copy.user).catch(() => undefined)
        this.changed()
        throw e
      }
      return to
    })
  }

  private async copyDatabase(from: Instance, to: Instance, { user, password }: Account, database: string): Promise<void> {
    const file = this.temporary(from, 'sql')
    try {
      await this.exec(dumpRun(this.input(from), adminLogin(from, database), file))
      await this.load(to, { user, password, database }, file)
    } finally {
      await rm(file, { force: true })
    }
  }

  /** The project uses the second instance now, and leaves its databases in the first one. */
  private async swap(project: Project, [from, account]: [Instance, Account], [to, copy]: [Instance, Account]): Promise<void> {
    const { instances, projects } = this.o
    try {
      await instances.save({ ...from, kept: [...from.kept, account] })
      await instances.save({ ...to, kept: to.kept.filter((k) => k !== copy) })
      await projects.setServices(project.id, project.services.map((s) => (s.instance === from.id ? { instance: to.id, account: copy } : s)))
    } catch (e) {
      for (const i of [from, to]) await instances.save(i)
      throw e
    }
    this.problems.delete(`${project.id}/${from.id}`)
    this.run(from.id).unprepared.delete(project.id)
    if (this.run(from.id).projects.delete(project.id)) this.run(to.id).projects.add(project.id)
    this.changed()
  }

  /** The databases that a move left in the instance `other`. */
  private copy(projectId: string, id: string, other: string): { project: Project; account: Account; to: Instance; copy: Account } {
    const project = this.o.projects.get(projectId)
    const account = accountOf(project, id)
    const to = this.o.instances.get(other)
    const copy = copyIn(to, account)
    if (!account || !copy) throw new AppError('NOT_FOUND', `${instanceTitle(to)} has no copy of these databases.`)
    return { project, account, to, copy }
  }

  /** The project uses the copy, and its databases of now are the copy after that. */
  useCopy(projectId: string, id: string, other: string): Promise<void> {
    return this.exclusive(async () => {
      const { project, account, to, copy } = this.copy(projectId, id, other)
      const problem = loginProblem(project, to.service, to.line)
      if (problem) throw new AppError('INVALID', problem)
      if (!this.build(to)) throw missing(to)
      await this.swap(project, [this.o.instances.get(id), account], [to, copy])
      void this.queue(id, () => this.settle(id)).catch(() => undefined)
    })
  }

  /** Deletes the copy, and its instance if that was only for this project and is empty now. */
  deleteCopy(projectId: string, id: string, other: string): Promise<void> {
    return this.exclusive(async () => {
      const { to, copy } = this.copy(projectId, id, other)
      await this.drop(to, copy.databases, copy.user)
      const now = await this.o.instances.save({ ...to, kept: to.kept.filter((k) => k !== copy) })
      if (to.project === projectId) {
        if (await exists(this.o.data.instanceData(other))) await this.use(other, () => this.findDatabases(now))
        if (!this.names(now).size) await this.remove(other)
      }
      this.changed()
    })
  }

  // --- Instances ---

  private async create(service: ServiceId, line: string, project: string | null): Promise<Instance> {
    const { instances } = this.o
    const base = [service, ...(hasLines(service) ? [line] : []), ...(service === 'mailpit' ? [] : [project ?? 'shared'])].join('-')
    let id = base
    for (let n = 2; instances.has(id); n++) id = `${base}-${n}`
    const port = await this.freePort(STANDARD_PORT[service], [])
    return instances.save({
      schema: 1, id, service, line, project, port, web_port: service === 'mailpit' ? await this.freePort(MAILPIT_WEB_PORT, [port]) : null,
      pinned: false, admin_password: isDatabase(service) ? newPassword() : null, kept: [],
    })
  }

  /** The first free port from the standard one (SVC-14). */
  private async freePort(standard: number, more: number[]): Promise<number> {
    const from = standard + (this.o.portOffset ?? 0)
    const used = new Set([...more, ...this.o.instances.all().flatMap((i) => [i.port, i.web_port])])
    for (let port = from; port <= 65535; port++) if (!used.has(port) && (await this.checkPort(port)).free) return port
    throw new AppError('NO_FREE_PORT', `All ports from ${from} are in use.`)
  }

  private checkPort(port: number): Promise<PortCheckResult> {
    return this.call('port.check', { host: '127.0.0.1', port })
  }

  start(id: string): Promise<void> {
    const run = this.run(this.o.instances.get(id).id)
    run.manual = true
    run.stopped = false
    return this.queue(id, () => this.settle(id, true))
  }

  /** The user stops it, also when projects use it. */
  stop(id: string): Promise<void> {
    const run = this.run(this.o.instances.get(id).id)
    run.manual = false
    run.stopped = true
    return this.queue(id, () => this.settle(id))
  }

  restart(id: string): Promise<void> {
    this.o.instances.get(id)
    return this.queue(id, async () => {
      await this.doStop(id)
      await this.settle(id, true)
    })
  }

  pin(id: string, pinned: boolean): Promise<void> {
    return this.exclusive(async () => {
      await this.o.instances.save({ ...this.o.instances.get(id), pinned })
      const run = this.run(id)
      if (pinned) run.stopped = false
      void this.queue(id, () => this.settle(id)).catch(() => undefined)
      this.changed()
    })
  }

  /** Changes the port, and restarts the instance if it runs (SVC-14). */
  setPort(id: string, port: number): Promise<void> {
    return this.exclusive(async () => {
      const i = this.o.instances.get(id)
      if (port === i.port) return
      const other = this.o.instances.all().find((x) => x.port === port || x.web_port === port)
      if (other) throw new AppError('PORT_IN_USE', `${instanceName(other)} has the port ${port}.`)
      const check = await this.checkPort(port)
      if (!check.free) throw portInUse(port, check)
      await this.o.instances.save({ ...i, port })
      const { state } = this.run(id)
      if (state !== 'stopped') void this.restart(id).catch(() => undefined)
      this.changed()
    })
  }

  /** Deletes an instance with its data (SVC-17). `name`: the user typed it. */
  delete(id: string, name: string): Promise<void> {
    return this.exclusive(async () => {
      const i = this.o.instances.get(id)
      if (name.trim().toLowerCase() !== instanceName(i).toLowerCase()) throw new AppError('INVALID', `Type "${instanceName(i)}" to delete it.`)
      const users = this.users(id)
      if (users.length) throw new AppError('IN_USE', `These projects use ${instanceTitle(i)}: ${users.map((p) => p.name).join(', ')}.`)
      await this.remove(id)
      this.changed()
    })
  }

  private async remove(id: string): Promise<void> {
    await this.queue(id, async () => {
      await this.doStop(id)
      await this.o.instances.remove(id)
    })
    this.runs.delete(id)
  }

  /** Restarts the running instances of a package that has a new build. */
  async updated(pkg: string, line: string): Promise<void> {
    await Promise.allSettled(this.running(pkg, line).map((i) => this.restart(i.id)))
  }

  /** The installed builds changed, and the view has their versions. */
  buildsChanged(): void {
    this.changed()
  }

  /** The packages of the services that a project uses. `line` is null if the newest one is correct. */
  packages({ services }: Project): { package: string; line: string | null }[] {
    return services.flatMap(({ instance }) => {
      const i = this.o.instances.find(instance)
      return i ? [{ package: servicePackage(i.service, this.platform), line: hasLines(i.service) ? i.line : null }] : []
    })
  }

  /** The instances that use the installed line of a package. */
  using(pkg: string, line: string): Instance[] {
    return this.o.instances.all().filter((i) => servicePackage(i.service, this.platform) === pkg && (!hasLines(i.service) || i.line === line))
  }

  running(pkg: string, line: string): Instance[] {
    return this.using(pkg, line).filter((i) => ['starting', 'running'].includes(this.run(i.id).state))
  }

  /** The file with the settings of the user (SVC-15). */
  async userFile(id: string): Promise<string> {
    const i = this.o.instances.get(id)
    const name = userFileName(i.service)
    if (!name) throw new AppError('NOT_FOUND', `${instanceTitle(i)} has no config file.`)
    const file = join(this.o.data.instanceConfig(id), name)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await createFile(file, NEW_USER_FILE[i.service])
    return file
  }

  /** Finds out if the file of the user changed after the last start. Then the server needs a restart. */
  async checkFile(id: string): Promise<void> {
    const run = this.run(id)
    const old = run.restart
    run.restart = run.user !== null && run.state === 'running' && (await this.readUser(this.o.instances.get(id))) !== run.user
    if (run.restart !== old) this.changed()
  }

  private async readUser(i: Instance): Promise<string> {
    return userFileName(i.service) ? readFile(await this.userFile(i.id), 'utf8') : ''
  }

  // --- Start and stop. All of it runs in the queue of the instance. ---

  private startPinned(): void {
    for (const { id, pinned } of this.o.instances.all()) if (pinned) void this.queue(id, () => this.settle(id)).catch(() => undefined)
  }

  private needed(id: string): boolean {
    const run = this.run(id)
    if (run.work > 0) return true
    return !run.stopped && (run.manual || run.projects.size > 0 || !!this.o.instances.find(id)?.pinned)
  }

  /** Starts or stops the instance. A failed one starts again only if something new needs it, or with `force`. */
  private async settle(id: string, force = false): Promise<void> {
    if (!this.o.instances.find(id)) return
    const needed = this.needed(id) || force
    const { state } = this.run(id)
    if (needed && state !== 'running') await this.doStart(this.o.instances.get(id))
    if (!needed && state !== 'stopped') await this.doStop(id)
    if (this.run(id).state !== 'running') return
    for (const project of this.run(id).unprepared) await this.prepare(project, this.o.instances.get(id))
  }

  /** Starts the instance when its ports are free, if something still needs it. */
  private waitForPorts({ id, port, web_port }: Instance): void {
    const ports = [port, ...(web_port === null ? [] : [web_port])]
    this.ports.start(id, ports, () => void this.queue(id, () => this.settle(id)).catch(() => undefined))
  }

  private build(i: Instance): ServiceBuild | null {
    return this.o.builds.service(servicePackage(i.service, this.platform), hasLines(i.service) ? i.line : null)
  }

  private socket(i: Instance): string | null {
    if (this.platform === 'win32' || !isDatabase(i.service)) return null
    const path = socketPath({ run: this.o.data.run, name: i.id, env: process.env, uid: process.getuid?.() ?? 0 })
    return i.service === 'postgresql' ? join(dirname(path), POSTGRES_SOCKET(i.port)) : path
  }

  private input(i: Instance): EngineInput {
    const build = this.build(i)
    if (!build) throw missing(i)
    const { data } = this.o
    return {
      instance: i, build, platform: this.platform, configDir: data.instanceConfig(i.id), dataDir: data.instanceData(i.id), runDir: data.instanceRun(i.id),
      logDir: data.instanceLogs(i.id), logs: logLimits(this.o.settings.get()), socket: this.socket(i), env: this.env,
    }
  }

  private async doStart(i: Instance): Promise<void> {
    const run = this.run(i.id)
    await this.doStop(i.id)
    this.set(run, 'starting', null)
    try {
      const input = this.input(i)
      for (const port of [i.port, i.web_port]) {
        const check = port === null ? null : await this.checkPort(port)
        if (!check || check.free) continue
        if (!check.denied) this.waitForPorts(i)
        throw portInUse(port!, check, instanceTitle(i))
      }
      const plan = planService(input)
      for (const dir of [input.configDir, input.runDir, join(input.runDir, 'tmp'), input.logDir]) await mkdir(dir, { recursive: true, mode: 0o700 })
      if (input.socket) await socketFolder(input.socket, this.o.data.run, process.getuid?.() ?? 0)
      run.user = await this.readUser(i)
      run.restart = false
      await writeChanged(plan.files)
      if (!(await exists(input.dataDir))) {
        this.set(run, 'starting', 'Preparing the data folder')
        await this.newData(i, plan)
      }
      run.spec = plan.start
      run.version = input.build.version
      const settled = new Promise<void>((resolve) => (run.settled = resolve))
      await this.call('proc.start', plan.start)
      await settled
      if (i.service === 'postgresql') await this.acceptsClients(run, input.dataDir)
    } catch (e) {
      this.set(run, 'failed', (e as Error).message)
      throw e
    } finally {
      run.settled = null
    }
    if (run.state === 'failed') throw new AppError('COMPANION', `${instanceTitle(i)}: ${run.detail}`)
  }

  /**
   * PostgreSQL opens its port before it accepts clients. After a crash, it
   * corrects its data first. The last line of its file has the state, which
   * `pg_ctl` reads too.
   */
  private async acceptsClients(run: Run, dataDir: string): Promise<void> {
    const end = Date.now() + START_MS
    while (run.state === 'running' && Date.now() < end) {
      const text = await readFile(join(dataDir, 'postmaster.pid'), 'utf8').catch(() => '')
      if (text.trimEnd().endsWith('\nready')) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /** The folder gets its name when it is complete, so a stop in the middle leaves no data that looks good. */
  private async newData(i: Instance, { create }: ServicePlan): Promise<void> {
    const { data } = this.o
    const [folder, tmp] = [data.instanceData(i.id), `${data.instanceData(i.id)}.new`]
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    await mkdir(tmp, { recursive: true, mode: 0o700 })
    if (create) {
      const { files, sql, run } = create(tmp)
      const script = this.temporary(i, 'sql')
      try {
        await writeChanged(files)
        if (sql.length) {
          await writeFile(script, MARIADB_BEFORE, { mode: 0o600 })
          for (const file of sql) await appendFile(script, Buffer.concat([await readFile(file), Buffer.from('\n')]))
          await appendFile(script, MARIADB_AFTER)
          run.stdin = script
        }
        await this.exec(run)
      } finally {
        for (const file of [script, ...Object.keys(files)]) await rm(file, { force: true })
      }
    }
    // On Windows, a virus scanner can hold a new file for a moment.
    for (let n = 0; ; n++) {
      try {
        return await rename(tmp, folder)
      } catch (e) {
        if (n === 20) throw e
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }

  private async doStop(id: string): Promise<void> {
    this.ports.end(id)
    const run = this.run(id)
    if (run.state === 'stopped') return
    if (run.state === 'failed') return this.set(run, 'stopped', null)
    const start = Date.now()
    run.asked = true
    const ended = new Promise<void>((resolve) => (run.ended = resolve))
    this.set(run, 'stopping', null)
    try {
      await this.call('proc.stop', { id: instanceProc(id) })
      await ended
    } catch {
      // It has ended before, or the companion is gone.
    }
    run.ended = null
    run.asked = false
    const killed = Date.now() - start >= STOP_MS
    this.set(run, 'stopped', killed ? `It did not stop in ${STOP_MS / 1000} seconds, so Webstack ended it. The server checks its data at the next start.` : null)
  }

  /** Runs work that needs the instance, and stops the instance after that if nothing else needs it. */
  private use<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = this.run(id)
    run.work++
    return this.queue(id, async () => {
      try {
        await this.settle(id)
        return await work()
      } finally {
        run.work--
        // The result does not wait for the stop.
        if (!this.needed(id)) void this.queue(id, () => this.settle(id)).catch(() => undefined)
      }
    })
  }

  /** Makes or corrects the databases and the account of a project (SVC-20). */
  private async prepare(projectId: string, i: Instance, strict = false): Promise<void> {
    const project = this.o.projects.get(projectId)
    const account = accountOf(project, i.id)
    const key = `${projectId}/${i.id}`
    this.run(i.id).unprepared.delete(projectId)
    let problem = loginProblem(project, i.service, i.line)
    if (account && isDatabase(i.service)) {
      try {
        await this.writeAccount(project, i, account)
      } catch (e) {
        if (strict) throw e
        problem = `The database of the project is not ready. ${(e as Error).message}`
      }
    }
    if (problem) this.problems.set(key, problem)
    else this.problems.delete(key)
    this.changed()
  }

  private async writeAccount(project: Project, i: Instance, account: Account): Promise<void> {
    // The PostgreSQL library in the old PHP builds for Windows does not know SCRAM.
    const old = hasOldLogin(project) && (i.service === 'postgresql' ? this.platform === 'win32' : i.line === '8.4')
    await this.sql(i, adminLogin(i), accountSql(i.service as DatabaseService, account, old))
  }

  private async findDatabases(i: Instance): Promise<void> {
    const text = await this.sql(i, adminLogin(i), LIST_SQL[i.service as DatabaseService])
    const names = text.split(/\r?\n/).filter((db) => DATABASE_NAME.test(db) && !isSystemDatabase(db))
    this.run(i.id).found = names
  }

  /** The text can have passwords, so it does not go into the arguments of a program. */
  private async sql(i: Instance, login: Login, text: string): Promise<string> {
    const file = this.temporary(i, 'sql')
    await writeFile(file, text, { mode: 0o600 })
    try {
      return await this.exec(sqlRun(this.input(i), login, file))
    } finally {
      await rm(file, { force: true })
    }
  }

  private async exec(run: ProcRun): Promise<string> {
    const r = await this.call<ProcRunResult>('proc.run', run)
    if (r.exit_code === 0) return r.stdout
    throw new AppError('COMPANION', r.timed_out ? 'The program did not end in time.' : errorText(r))
  }

  // --- State ---

  private run(id: string): Run {
    let run = this.runs.get(id)
    if (!run) this.runs.set(id, (run = NEW_RUN()))
    return run
  }

  private set(run: Run, state: InstanceState, detail: string | null): void {
    run.state = state
    run.detail = detail
    this.changed()
  }

  private onState(ev: ProcStateEvent): void {
    const id = /^instance:([^/]+)\/server$/.exec(ev.id)?.[1]
    const run = id === undefined ? undefined : this.runs.get(id)
    if (!run) return
    switch (ev.state) {
      case 'starting':
        // The companion starts it again after a crash.
        if (run.state !== 'starting') this.set(run, 'starting', run.detail)
        return
      case 'running':
        // It has a detail if it did not accept connections in time.
        if (!ev.detail) return
        this.set(run, 'running', ev.detail)
        return run.settled?.()
      case 'ready':
        this.set(run, 'running', null)
        return run.settled?.()
      case 'backoff':
        return this.set(run, 'starting', `${whyStopped(ev, run.spec)} It starts again.`)
      case 'exited':
      case 'failed':
        if (!run.asked) this.set(run, 'failed', whyStopped(ev, run.spec))
        run.settled?.()
        run.ended?.()
    }
  }

  private onCompanionExit(): void {
    this.ports.end()
    for (const run of this.runs.values()) {
      if (run.state === 'stopped') continue
      run.projects.clear()
      run.unprepared.clear()
      run.state = 'stopped'
      run.detail = 'The companion stopped, so the service stopped too.'
      run.settled?.()
      run.ended?.()
    }
    this.changed()
  }

  private async call<T>(method: string, params: unknown): Promise<T> {
    try {
      return await this.o.companion.call<T>(method, params)
    } catch (e) {
      throw new AppError('COMPANION', explain(e as Error))
    }
  }

  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work, work)
    this.queues.set(id, run.catch(() => undefined))
    return run
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.changes.then(work, work)
    this.changes = run.catch(() => undefined)
    return run
  }
}

const accountOf = (p: Project, instance: string): Account | null => p.services.find((s) => s.instance === instance)?.account ?? null

const missing = (i: Instance): AppError => new AppError('BUILD_MISSING', `${instanceTitle(i)} is not installed.`)

function portInUse(port: number, { denied, ...holder }: PortCheckResult, name?: string): AppError {
  if (denied) return new AppError('PORT_IN_USE', `The system does not let the app use the port ${port}.`)
  const by = portHolder(holder)
  return new AppError('PORT_IN_USE', `The port ${port}${name ? ` of ${name}` : ''} is in use by ${by}. Stop that program, or change the port.${name ? ` Webstack starts ${name} when the port is free.` : ''}`)
}

/** A name for a database or an account that nothing else has. */
function freeName(project: string, used: ReadonlySet<string>, max = 60): string {
  const taken = (name: string): boolean => used.has(name) || isReserved(name)
  const base = project.replaceAll('-', '_').slice(0, max - 4)
  if (!taken(base)) return base
  for (let n = 2; ; n++) if (!taken(`${base}_${n}`)) return `${base}_${n}`
}

/** The message of a database program, without what is not useful to the user. */
function errorText({ stderr, stdout, exit_code }: ProcRunResult): string {
  const lines = (stderr.trim() || stdout.trim()).split(/\r?\n/)
  const errors = lines.filter((l) => /error|fatal/i.test(l))
  return (errors.length ? errors : lines.slice(-1)).slice(0, 3).join(' ').trim() || `The program ended with exit code ${exit_code}.`
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)
