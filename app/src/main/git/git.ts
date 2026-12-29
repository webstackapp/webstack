// The `git` of the user (GIT-1). The app does not store or ask for passwords
// (GIT-2), so a command that needs an answer must fail at once.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { delimiter } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { AppError } from '@shared/result'
import { findCommand, findPath, searchPath, type Computer } from '../apps/find'
import { sessionEnv, type Session } from '../apps/shell'
import { userEnv } from '../apps/start'
import { Output } from './parse'

const READ_MS = 30_000
const MAX_OUTPUT = 64 * 1024 * 1024
/** A command stops by itself in this time after the user cancels it. */
const KILL_MS = 5000

/** Without it, Git for Windows stops at 260 characters. */
export const LONG_PATHS = 'core.longpaths=true'

/** They tell Git to use a different repository. */
const OTHER_REPOSITORY = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX']

export interface Finished {
  ok: boolean
  output: string
}

export interface RunOptions {
  signal: AbortSignal
  onOutput: (text: string) => void
  /** The programs of the project, for the hooks of the repository. */
  session?: Pick<Session, 'path' | 'env' | 'defaults'> | undefined
}

export class Git {
  private exe: string | null = null

  constructor(private readonly computer: Computer) {}

  /** The path of Git, or null. Looks again until it finds Git, because the user can install it now. */
  async program(): Promise<string | null> {
    return (this.exe ??= await this.find())
  }

  /** For example `2.47.1`. */
  async version(): Promise<string> {
    const text = await this.read(this.computer.home, ['--version'])
    return /\d+(\.\d+)+/.exec(text)?.[0] ?? text.trim()
  }

  private async find(): Promise<string | null> {
    const { computer } = this
    const exe = await findCommand('git', computer)
    if (exe) return exe === '/usr/bin/git' && computer.platform === 'darwin' && !(await hasMacTools()) ? null : exe
    if (computer.platform !== 'win32') return null
    for (const place of ['%ProgramFiles%\\Git\\cmd\\git.exe', '%LOCALAPPDATA%\\Programs\\Git\\cmd\\git.exe']) {
      const found = await findPath(place, computer)
      if (found) return found
    }
    return null
  }

  /** Reads from a repository. Throws the message of Git. `none`: the exit code for "nothing found". */
  async read(cwd: string, args: string[], none?: number): Promise<string> {
    const exe = await this.needed()
    // It must not start a program of the repository to get objects or credentials.
    const env = { ...this.env(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0' }
    return new Promise((resolve, reject) => {
      execFile(exe, [...this.options, ...args], { cwd, env, timeout: READ_MS, maxBuffer: MAX_OUTPUT, windowsHide: true }, (e, stdout, stderr) => {
        if (!e || e.code === none) resolve(stdout)
        else reject(new AppError('GIT', stripVTControlCharacters(stderr).trim() || e.message))
      })
    })
  }

  /** Runs a command that can use the network. `onOutput` gets all the output until now. */
  async run(cwd: string, args: string[], { signal, onOutput, session }: RunOptions): Promise<Finished> {
    const exe = await this.needed()
    const own = this.env()
    const env = { ...(session ? sessionEnv(own, session, this.computer.platform) : own), ...(await this.quiet(cwd)) }
    const output = new Output()
    return new Promise((resolve) => {
      const unix = this.computer.platform !== 'win32'
      // A new session has no terminal, so neither Git nor SSH can ask there.
      const child = spawn(exe, [...this.options, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: unix, windowsHide: true })
      const cancel = (): void => kill(child, unix)
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', (text: string) => {
          output.write(stripVTControlCharacters(text))
          onOutput(output.text)
        })
      }
      child.once('error', (e) => output.write(`${e.message}\n`))
      child.once('close', (code) => {
        signal.removeEventListener('abort', cancel)
        resolve({ ok: code === 0 && !signal.aborted, output: output.text })
      })
    })
  }

  private get options(): string[] {
    return this.computer.platform === 'win32' ? ['-c', LONG_PATHS] : []
  }

  private async needed(): Promise<string> {
    const exe = await this.program()
    if (!exe) throw new AppError('NOT_FOUND', 'Git is not installed.')
    return exe
  }

  private env(): Record<string, string> {
    const { computer } = this
    const env = userEnv(computer.env)
    for (const name of OTHER_REPOSITORY) delete env[name]
    const path = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
    // Git starts its credential helper by name.
    return { ...env, [path]: searchPath(computer).join(delimiter), LANGUAGE: 'en' }
  }

  /** The variables that stop each question of Git and SSH. */
  private async quiet(cwd: string): Promise<Record<string, string>> {
    const { env } = this.computer
    const own = env['GIT_SSH_COMMAND'] || (await this.read(cwd, ['config', 'core.sshCommand'], 1).catch(() => '')).trim()
    const ssh = own || (env['GIT_SSH'] ? `"${env['GIT_SSH']}"` : 'ssh')
    return {
      GIT_TERMINAL_PROMPT: '0',
      // Empty: Git uses no program for passwords, also not the one of SSH.
      GIT_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'never',
      GIT_SSH_COMMAND: `${ssh} ${/plink/i.test(ssh) ? '-batch' : '-o BatchMode=yes'}`,
    }
  }
}

/** Without the tools of Apple, `/usr/bin/git` opens a dialog to install them. */
const hasMacTools = (): Promise<boolean> => new Promise((resolve) => execFile('/usr/bin/xcode-select', ['-p'], (e) => resolve(!e)))

/** Git has child processes, for example SSH. */
function kill(child: ChildProcess, unix: boolean): void {
  if (!child.pid) return
  if (!unix) return void execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined)
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-child.pid!, name)
    } catch {
      // It has ended.
    }
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), KILL_MS)
  child.once('close', () => clearTimeout(timer))
}
