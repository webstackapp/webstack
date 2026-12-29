// The terminal applications, and how each of them runs a command in a
// folder.
import type { TerminalId } from '@shared/apps'
import { findBundle, findCommand, findPath, type Computer } from './find'

export interface Terminal {
  /** The shell that it runs on Windows. */
  shell?: 'cmd'
  /** False: it opens a folder, but cannot run a command. */
  runs: boolean
  start: (folder: string, command: string[]) => string[]
  /** Windows: the arguments have their quotes. */
  verbatim?: boolean
}

/** Without a choice of the user, the first one that is there. */
export const AUTOMATIC: Partial<Record<NodeJS.Platform, TerminalId[]>> = {
  darwin: ['system'],
  win32: ['windows-terminal', 'powershell'],
  linux: ['system', 'gnome-terminal', 'ptyxis', 'konsole'],
}

const OPEN = '/usr/bin/open'
const POWERSHELL = ['%ProgramFiles%\\PowerShell\\7\\pwsh.exe', '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']

const runs = (start: Terminal['start']): Terminal => ({ runs: true, start })

export async function findTerminal(id: TerminalId, computer: Computer): Promise<Terminal | null> {
  const { platform, home } = computer
  if (platform === 'darwin') return findMac(id, home)
  if (platform === 'win32') return findWindows(id, computer)
  return findLinux(id, computer)
}

async function findMac(id: TerminalId, home: string): Promise<Terminal | null> {
  const names: Partial<Record<TerminalId, string>> = { system: 'Terminal.app', iterm: 'iTerm.app', ghostty: 'Ghostty.app', warp: 'Warp.app' }
  const app = names[id] && (await findBundle(names[id], home))
  if (!app) return null
  if (id === 'ghostty') return runs((folder, command) => [OPEN, '-n', '-a', app, '--args', `--working-directory=${folder}`, '-e', ...command])
  return runs((_folder, command) => [OPEN, '-a', app, ...command])
}

async function findLinux(id: TerminalId, computer: Computer): Promise<Terminal | null> {
  const find = (name: string): Promise<string | null> => findCommand(name, computer)
  if (id === 'system') {
    const standard = await find('xdg-terminal-exec')
    if (standard) return runs((_folder, command) => [standard, ...command])
    const debian = await find('x-terminal-emulator')
    return debian === null ? null : runs((_folder, command) => [debian, '-e', ...command])
  }
  const args: Partial<Record<TerminalId, (folder: string) => string[]>> = {
    'gnome-terminal': (folder) => [`--working-directory=${folder}`, '--'],
    ptyxis: (folder) => ['--new-window', '-d', folder, '--'],
    konsole: (folder) => ['--workdir', folder, '-e'],
  }
  const own = args[id]
  const exe = own && (await find(id))
  return exe ? runs((folder, command) => [exe, ...own(folder), ...command]) : null
}

async function findWindows(id: TerminalId, computer: Computer): Promise<Terminal | null> {
  if (id === 'windows-terminal') {
    const exe = await findPath('%LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe', computer)
    // It splits its command line at each `;`.
    return exe === null ? null : runs((folder, command) => [exe, '-d', ...[folder, ...command].map((word) => word.replaceAll(';', '\\;'))])
  }
  if (id !== 'powershell' && id !== 'cmd') return null
  const cmd = await commandPromptPath(computer)
  // Only `start` gives a console program of this app its own window.
  const start: Terminal['start'] = (folder, command) => [cmd, '/d', '/s', '/c', `"start "" /d ${quote(folder)} ${command.map(quote).join(' ')}"`]
  return { runs: true, start, verbatim: true, ...(id === 'cmd' && { shell: 'cmd' }) }
}

const quote = (word: string): string => (/^[\w/\\:.-]+$/.test(word) ? word : `"${word}"`)

export const commandPromptPath = async (computer: Computer): Promise<string> => (await findPath('%SystemRoot%\\System32\\cmd.exe', computer)) ?? 'cmd.exe'

export async function powerShellPath(computer: Computer): Promise<string> {
  for (const path of POWERSHELL) {
    const exe = await findPath(path, computer)
    if (exe) return exe
  }
  return 'powershell.exe'
}
