// The external editor, the Git client and the terminal (CLI-1, CLI-30, CLI-31,
// GIT-8).
import { mkdir, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { shell } from 'electron'
import { CUSTOM, EDITORS, GIT_CLIENTS, TERMINALS, type EditorId, type FoundApps, type GitClientId, type TerminalId } from '@shared/apps'
import type { AppCheck, SystemChecks } from '@shared/diagnostics'
import { AppError } from '@shared/result'
import { writeChanged } from '../runtime/files'
import type { SettingsStore } from '../storage/settings'
import { findApp, type Computer, type Start } from './find'
import { KNOWN_EDITORS, KNOWN_GIT_CLIENTS, type KnownApp, type Target } from './known'
import { commandPrompt, powerShell, sessionEnv, unixShell, type Session, type ShellStart } from './shell'
import { fill, splitCommand, startProgram, userEnv } from './start'
import { AUTOMATIC, commandPromptPath, findTerminal, powerShellPath, type Terminal } from './terminals'

const EDITOR_NAMES = Object.keys(EDITORS) as EditorId[]
const GIT_CLIENT_NAMES = Object.keys(GIT_CLIENTS) as GitClientId[]
const TERMINAL_NAMES = Object.keys(TERMINALS) as TerminalId[]

export class ExternalApps {
  constructor(
    private readonly settings: SettingsStore,
    private readonly computer: Computer,
  ) {}

  /** Looks each time, because the user can install an application while Webstack runs. */
  async found(): Promise<FoundApps> {
    const [editors, git_clients, terminals] = await Promise.all([
      installed(EDITOR_NAMES, (name) => findApp(KNOWN_EDITORS[name], this.computer)),
      installed(GIT_CLIENT_NAMES, (name) => findApp(KNOWN_GIT_CLIENTS[name], this.computer)),
      installed(TERMINAL_NAMES, (name) => findTerminal(name, this.computer)),
    ])
    return { editors, git_clients, terminals, terminal: this.automatic().find((name) => terminals.includes(name)) ?? null }
  }

  /** The editor and the terminal that the app uses now (LOG-6). */
  async check(): Promise<Pick<SystemChecks, 'editor' | 'terminal'>> {
    const { editors, terminals, terminal: automatic } = await this.found()
    const { editor, terminal } = this.settings.get().apps
    return { editor: checkApp(EDITORS, editors, editor, editors[0] ?? null), terminal: checkApp(TERMINALS, terminals, terminal, automatic) }
  }

  /** Without an editor, the system opens the file in its default application. */
  async openFile(target: Target): Promise<null> {
    const start = await this.editor()
    if (start) await startProgram(start(target), 'The editor')
    else await openPath(target.path)
    return null
  }

  async openFolder(path: string): Promise<null> {
    const start = await this.editor()
    if (!start) throw new AppError('NOT_FOUND', 'Webstack finds no editor on this computer. Set a command in Settings, Other apps.')
    await startProgram(start({ path }), 'The editor')
    return null
  }

  /** The default is the editor (GIT-8). */
  async openGitClient(folder: string): Promise<null> {
    const { git_client, git_client_command } = this.settings.get().apps
    const start = await this.start(git_client, git_client_command, KNOWN_GIT_CLIENTS, [], 'Git client')
    if (!start) return this.openFolder(folder)
    await startProgram(start({ path: folder }), 'The Git client')
    return null
  }

  /** `dir`: a private folder for the files of the shell. */
  async openTerminal(session: Session, dir: string): Promise<null> {
    const { platform } = this.computer
    if (!(await stat(session.folder).then((s) => s.isDirectory(), () => false))) {
      throw new AppError('FOLDER_MISSING', `The folder "${session.folder}" does not exist.`)
    }
    const terminal = await this.terminal(session)
    const { files, argv } = await this.shell(session, dir, terminal)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeChanged(files, 0o700)
    const env = userEnv(this.computer.env)
    await startProgram(terminal.start(session.folder, argv), 'The terminal', {
      cwd: session.folder,
      // Many terminals have one process for all windows, so a variable here would also get into the windows of
      // other projects. The shell reads the variables from its files. The Command Prompt has its own process.
      env: terminal.shell === 'cmd' ? sessionEnv(env, session, platform) : env,
      verbatim: terminal.verbatim ?? false,
    })
    return null
  }

  private async shell(session: Session, dir: string, terminal: Terminal): Promise<ShellStart> {
    const { platform, env } = this.computer
    if (platform !== 'win32') return unixShell(session, { dir, shell: env['SHELL'] || userInfo().shell || '/bin/sh', platform })
    if (terminal.shell === 'cmd') return commandPrompt(session, await commandPromptPath(this.computer))
    return powerShell(session, { dir, exe: await powerShellPath(this.computer) })
  }

  /** A terminal that cannot run the command of the session gives its place to the automatic one. */
  private async terminal({ command }: Session): Promise<Terminal> {
    const { terminal: choice, terminal_command } = this.settings.get().apps
    if (choice === CUSTOM) {
      const custom = customTerminal(terminal_command)
      if (custom.runs || !command) return custom
    } else if (choice !== null) {
      const chosen = await findTerminal(choice, this.computer)
      if (!chosen) throw notFound('terminal')
      if (chosen.runs || !command) return chosen
    }
    for (const name of this.automatic()) {
      const terminal = await findTerminal(name, this.computer)
      if (terminal) return terminal
    }
    throw new AppError('NOT_FOUND', 'Webstack finds no terminal on this computer. Set a command in Settings, Other apps.')
  }

  private automatic(): TerminalId[] {
    return AUTOMATIC[this.computer.platform] ?? []
  }

  private editor(): Promise<Start | null> {
    const { editor, editor_command } = this.settings.get().apps
    return this.start(editor, editor_command, KNOWN_EDITORS, EDITOR_NAMES, 'editor')
  }

  /** Null: the user selected nothing, and the app finds none of `automatic`. */
  private async start<K extends string>(
    choice: K | typeof CUSTOM | null, command: string | null, known: Record<K, KnownApp>, automatic: K[], kind: string,
  ): Promise<Start | null> {
    if (choice === CUSTOM) return customStart(command, kind)
    for (const name of choice === null ? automatic : [choice]) {
      const start = await findApp(known[name], this.computer)
      if (start) return start
    }
    if (choice === null) return null
    throw notFound(kind)
  }
}

function checkApp<K extends string>(names: Record<K, string>, installed: K[], choice: K | typeof CUSTOM | null, automatic: K | null): AppCheck {
  if (choice === CUSTOM) return { state: 'found', name: null }
  if (choice !== null) return { state: installed.includes(choice) ? 'found' : 'missing', name: names[choice] }
  return automatic === null ? { state: 'none', name: null } : { state: 'found', name: names[automatic] }
}

const notFound = (kind: string): AppError =>
  new AppError('NOT_FOUND', `Webstack does not find the ${kind} of the settings. Select a different one in Settings, Other apps.`)

async function installed<K extends string>(names: K[], find: (name: K) => Promise<unknown>): Promise<K[]> {
  const found = await Promise.all(names.map(find))
  return names.filter((_, i) => found[i])
}

function customWords(command: string | null, kind: string): string[] {
  const words = splitCommand(command ?? '')
  if (!words.length) throw new AppError('INVALID', `The command of the ${kind} is empty. Write it in Settings, Other apps.`)
  return words
}

/** Without `{command}`, the terminal starts in the folder, without the environment of the project. */
export function customTerminal(text: string | null): Terminal {
  const words = customWords(text, 'terminal')
  return {
    runs: words.includes('{command}'),
    start: (folder, command) => words.flatMap((word) => (word === '{command}' ? command : fill([word], { folder }))),
  }
}

/** Without `{path}`, the path is the last argument. */
export function customStart(command: string | null, kind: string): Start {
  const words = customWords(command, kind)
  const all = words.some((w) => w.includes('{path}')) ? words : [...words, '{path}']
  return ({ path, line }) => fill(all, { path, line: String(line ?? 1) })
}

async function openPath(path: string): Promise<void> {
  // macOS has no default app for the config files, but it always has a text editor.
  if (process.platform === 'darwin') return startProgram(['/usr/bin/open', '-t', path], 'The text editor')
  const problem = await shell.openPath(path)
  if (problem) throw new AppError('NOT_FOUND', problem)
}
