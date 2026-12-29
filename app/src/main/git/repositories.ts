// The Git repositories of the projects (functional spec 13): their state, and
// the commands that the user starts.
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CloneInput, GitAction, GitRun, GitState, GitView } from '@shared/git'
import type { Project } from '@shared/project'
import { AppError } from '@shared/result'
import { commandLine, type Session } from '../apps/shell'
import type { ProjectRegistry } from '../projects/registry'
import { FolderWatchers } from '../projects/watch'
import { LONG_PATHS, type Git } from './git'
import { needsAnswer } from './parse'
import { gitFolder, readState } from './state'

const OUTPUT_MS = 100
/** So many repositories are read at the same time. */
const READERS = 4
/** The files that change with the state. Git writes a file with `.lock` first. */
const STATE_FILES = /^(HEAD|index|FETCH_HEAD|packed-refs|config)(\.lock)?$/

export interface RepositoriesOptions {
  git: Git
  projects: ProjectRegistry
  platform: NodeJS.Platform
  /** The programs of a project, for the hooks of its repository. */
  environment: (project: Project) => Promise<Pick<Session, 'path' | 'env' | 'defaults'>>
}

interface Repository {
  root: string
  /** Null: the root is not a repository. */
  state: Omit<GitState, 'run'> | null
  run: GitRun | null
  cancel: AbortController | null
  /** Resolves when the state is read. `again`: something changed during the read. */
  reading: Promise<void> | null
  again: boolean
}

export class Repositories extends EventEmitter<{ change: [GitView]; clone: [GitRun] }> {
  private readonly all = new Map<string, Repository>()
  private installed = true
  private cloning: AbortController | null = null
  private readonly watchers: FolderWatchers

  constructor(private readonly o: RepositoriesOptions) {
    super()
    this.watchers = new FolderWatchers(o.platform, STATE_FILES, (id) => void this.readOne(id).then(() => this.changed()))
    o.projects.on('change', () => void this.refresh((id, root) => this.all.get(id)?.root !== root))
  }

  view(): GitView {
    const states = [...this.all.values()].flatMap(({ state, run }) => (state ? [{ ...state, run }] : []))
    return { installed: this.installed, states }
  }

  /** Reads the state of all the projects, or of those that `which` selects. */
  async refresh(which: (id: string, root: string) => boolean = () => true): Promise<void> {
    this.installed = (await this.o.git.program()) !== null
    const projects = this.o.projects.all()
    const ids = new Set(projects.map((p) => p.id))
    for (const [id, r] of this.all) {
      if (ids.has(id)) continue
      this.forget(id, r)
      this.all.delete(id)
    }
    const queue = projects.filter((p) => which(p.id, p.root)).map((p) => p.id)
    const reader = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await this.readOne(id)
    }
    await Promise.all(Array.from({ length: READERS }, reader))
    this.changed()
  }

  /** The project shows now (GIT-5). A change of a file in the project does not change a file of Git. */
  async refreshOne(id: string): Promise<void> {
    if (!this.all.get(id)?.state) return
    await this.readOne(id)
    this.changed()
  }

  /** The window of the app got or lost the focus (GIT-5). */
  setActive(active: boolean): void {
    this.watchers.setActive(active)
    if (active) void this.refresh()
  }

  close(): void {
    this.cloning?.abort()
    for (const r of this.all.values()) r.cancel?.abort()
    this.all.clear()
    this.watchers.close()
  }

  /** Fetch, pull or push (GIT-6). Its output and its end come with `change`. */
  start(id: string, action: GitAction): void {
    const project = this.o.projects.get(id)
    const r = this.all.get(id)
    if (!r?.state) throw new AppError('NOT_FOUND', `The project "${project.name}" has no Git repository.`)
    if (r.run?.state === 'running') throw new AppError('IN_USE', `"${r.run.command}" runs now.`)
    const cancel = (r.cancel = new AbortController())
    r.run = this.newRun(action, [action])
    this.changed()
    void (async () => {
      const session = await this.o.environment(project).catch(() => undefined)
      const end = await this.follow(r.run!, project.root, [action, '--progress'], cancel.signal, session, (run) => {
        r.run = run
        this.changed()
      })
      r.cancel = null
      await this.readOne(id)
      r.run = end
      this.changed()
    })()
  }

  cancel(id: string): void {
    this.all.get(id)?.cancel?.abort()
  }

  /** The command of the last action, for the terminal of the user. */
  lastCommand(id: string): string[] {
    const run = this.all.get(id)?.run
    if (!run) throw new AppError('NOT_FOUND', 'No Git command ran for this project.')
    return ['git', run.action]
  }

  /** The user asked for it when they made the project (PRJ-14). */
  async init(id: string): Promise<void> {
    const { root } = this.o.projects.get(id)
    await this.o.git.read(root, ['init'])
    // For the Git in the terminal of the user.
    if (this.o.platform === 'win32') await this.o.git.read(root, ['config', ...LONG_PATHS.split('=')])
    await this.readOne(id)
    this.changed()
  }

  /** Resolves at the end of the clone, also if it failed (GIT-2, GIT-3). The folder is new or empty. */
  async clone(input: CloneInput): Promise<GitRun> {
    if (this.cloning) throw new AppError('IN_USE', 'Webstack clones a repository now.')
    const { root } = input
    const command = cloneCommand(input).slice(1)
    const cancel = (this.cloning = new AbortController())
    try {
      const parent = await this.cloneFolder(root)
      const isNew = !existsSync(root)
      const run = this.newRun('clone', command)
      this.emit('clone', run)
      const end = await this.follow(run, parent, ['clone', '--progress', ...(this.o.platform === 'win32' ? ['-c', LONG_PATHS] : []), ...command.slice(1)], cancel.signal, undefined, (r) => this.emit('clone', r))
      // Git removes its files when it stops. On Windows it cannot, because the system ends it.
      if (cancel.signal.aborted && isNew && this.o.platform === 'win32') await rm(root, { recursive: true, force: true, maxRetries: 10 }).catch(() => undefined)
      return end
    } finally {
      this.cloning = null
    }
  }

  cancelClone(): void {
    this.cloning?.abort()
  }

  /** Checks the new folder, and makes the one that contains it. */
  async cloneFolder(root: string): Promise<string> {
    await this.o.projects.checkNewRoot(root)
    const parent = dirname(root)
    await mkdir(parent, { recursive: true }).catch((e: Error) => {
      throw new AppError('INVALID', `The folder "${parent}" cannot be made: ${e.message}`)
    })
    return parent
  }

  private newRun(action: GitRun['action'], command: string[]): GitRun {
    return { action, state: 'running', command: commandLine(['git', ...command], this.o.platform), output: '', needs_answer: false }
  }

  private async follow(
    run: GitRun, cwd: string, args: string[], signal: AbortSignal, session: Pick<Session, 'path' | 'env' | 'defaults'> | undefined, onChange: (run: GitRun) => void,
  ): Promise<GitRun> {
    let output = ''
    let timer: NodeJS.Timeout | null = null
    const onOutput = (text: string): void => {
      output = text
      timer ??= setTimeout(() => {
        timer = null
        onChange({ ...run, output })
      }, OUTPUT_MS)
    }
    const end = await this.o.git.run(cwd, args, { signal, onOutput, session }).catch((e: Error) => ({ ok: false, output: e.message }))
    if (timer) clearTimeout(timer)
    const text = signal.aborted ? `${end.output}\nCancelled.`.trim() : end.output
    return { ...run, output: text, state: end.ok ? 'done' : 'failed', needs_answer: !end.ok && !signal.aborted && needsAnswer(end.output) }
  }

  private async readOne(id: string): Promise<void> {
    const root = this.o.projects.all().find((p) => p.id === id)?.root
    if (root === undefined) return
    let r = this.all.get(id)
    if (r?.root !== root) {
      if (r) this.forget(id, r)
      r = { root, state: null, run: null, cancel: null, reading: null, again: false }
      this.all.set(id, r)
    }
    if (r.reading) r.again = true
    else r.reading = this.readNow(id, r).finally(() => (r.reading = null))
    await r.reading
  }

  private async readNow(id: string, r: Repository): Promise<void> {
    do {
      r.again = false
      const state = this.installed ? await readState(this.o.git, r.root) : null
      r.state = state && { project: id, ...state }
    } while (r.again)
    if (this.all.get(id) !== r) return
    const dir = r.state && (await gitFolder(r.root))
    if (dir) await this.watchers.watch(id, dir)
    else this.watchers.forget(id)
  }

  private forget(id: string, r: Repository): void {
    this.watchers.forget(id)
    r.cancel?.abort()
  }

  private last = ''
  private changed(): void {
    const view = this.view()
    const text = JSON.stringify(view)
    if (text === this.last) return
    this.last = text
    this.emit('change', view)
  }
}

/** The address of the user is never an option of Git. */
export const cloneCommand = ({ url, branch, root }: CloneInput): string[] =>
  ['git', 'clone', ...(branch ? [`--branch=${branch}`] : []), '--', url, root]
