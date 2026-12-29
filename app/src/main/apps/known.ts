// Where the known applications are, and how they open a file or a folder.
// An application that is not here, or in a different place, needs a
// command of the user.
import type { EditorId, GitClientId } from '@shared/apps'

export interface Target {
  path: string
  line?: number | undefined
}

/** How to start an application on one system. */
interface Place {
  /**
   * macOS: the name of the bundle in a folder for applications. Windows: paths
   * with variables, where `*` stands for a version. Linux: names of commands.
   */
  at: string[]
  /** macOS: the command line program in the bundle. Without it, `open` starts the application. */
  cli?: string
  /** macOS: `open` gives the target as an argument, and not as a document. */
  asArgs?: boolean
}

export interface KnownApp {
  darwin?: Place
  win32?: Place
  linux?: Place
  args: (target: Target) => string[]
}

const PROGRAMS = ['%LOCALAPPDATA%\\Programs', '%ProgramFiles%']
const inPrograms = (...paths: string[]): string[] => PROGRAMS.flatMap((dir) => paths.map((p) => `${dir}\\${p}`))

const withLine = ({ path, line }: Target): string => (line ? `${path}:${line}` : path)
const goto = (t: Target): string[] => (t.line ? ['--goto', withLine(t)] : [t.path])
const folder = ({ path }: Target): string[] => [path]

const vscode: KnownApp = {
  darwin: { at: ['Visual Studio Code.app'], cli: 'Contents/Resources/app/bin/code' },
  win32: { at: inPrograms('Microsoft VS Code\\Code.exe') },
  linux: { at: ['code'] },
  args: goto,
}

export const KNOWN_EDITORS: Record<EditorId, KnownApp> = {
  vscode,
  phpstorm: {
    darwin: { at: ['PhpStorm.app'], asArgs: true },
    win32: { at: [...inPrograms('PhpStorm*\\bin\\phpstorm64.exe'), '%ProgramFiles%\\JetBrains\\PhpStorm*\\bin\\phpstorm64.exe'] },
    linux: { at: ['phpstorm', 'phpstorm.sh'] },
    args: ({ path, line }) => (line ? ['--line', String(line), path] : [path]),
  },
  cursor: {
    darwin: { at: ['Cursor.app'], cli: 'Contents/Resources/app/bin/cursor' },
    win32: { at: inPrograms('cursor\\Cursor.exe') },
    linux: { at: ['cursor'] },
    args: goto,
  },
  zed: {
    darwin: { at: ['Zed.app'], cli: 'Contents/MacOS/cli' },
    win32: { at: inPrograms('Zed\\bin\\zed.exe', 'Zed\\Zed.exe') },
    // Some distributions have a different program with the name `zed`.
    linux: { at: ['zeditor', 'zed'] },
    args: (t) => [withLine(t)],
  },
  sublime: {
    darwin: { at: ['Sublime Text.app'], cli: 'Contents/SharedSupport/bin/subl' },
    win32: { at: ['%ProgramFiles%\\Sublime Text\\subl.exe', '%ProgramFiles%\\Sublime Text 3\\subl.exe'] },
    linux: { at: ['subl'] },
    args: (t) => [withLine(t)],
  },
  vscodium: {
    darwin: { at: ['VSCodium.app'], cli: 'Contents/Resources/app/bin/codium' },
    win32: { at: inPrograms('VSCodium\\VSCodium.exe') },
    linux: { at: ['codium', 'vscodium'] },
    args: goto,
  },
  // Plasma has it from the start, so it is the last one.
  kate: {
    linux: { at: ['kate'] },
    args: ({ path, line }) => (line ? ['--line', String(line), path] : [path]),
  },
}

export const KNOWN_GIT_CLIENTS: Record<GitClientId, KnownApp> = {
  vscode,
  fork: {
    darwin: { at: ['Fork.app'] },
    win32: { at: ['%LOCALAPPDATA%\\Fork\\current\\Fork.exe', '%LOCALAPPDATA%\\Fork\\Fork.exe'] },
    args: folder,
  },
  gitkraken: {
    darwin: { at: ['GitKraken.app'], asArgs: true },
    win32: { at: ['%LOCALAPPDATA%\\gitkraken\\app-*\\gitkraken.exe'] },
    linux: { at: ['gitkraken'] },
    args: ({ path }) => ['-p', path],
  },
  tower: { darwin: { at: ['Tower.app'], cli: 'Contents/MacOS/gittower' }, args: folder },
  'sublime-merge': {
    darwin: { at: ['Sublime Merge.app'], cli: 'Contents/SharedSupport/bin/smerge' },
    win32: { at: ['%ProgramFiles%\\Sublime Merge\\smerge.exe'] },
    linux: { at: ['smerge'] },
    args: folder,
  },
  'github-desktop': {
    darwin: { at: ['GitHub Desktop.app'], asArgs: true },
    win32: { at: ['%LOCALAPPDATA%\\GitHubDesktop\\app-*\\GitHubDesktop.exe'] },
    args: ({ path }) => [`--cli-open=${path}`],
  },
  sourcetree: {
    darwin: { at: ['Sourcetree.app'] },
    win32: { at: ['%LOCALAPPDATA%\\SourceTree\\SourceTree.exe'] },
    args: folder,
  },
}
