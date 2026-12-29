// Applications of the user that Webstack opens: the external editor, the Git
// client and the terminal (functional spec 12.1, 12.4 and 13).

export const EDITORS = {
  vscode: 'VS Code', phpstorm: 'PhpStorm', cursor: 'Cursor', zed: 'Zed', sublime: 'Sublime Text', vscodium: 'VSCodium', kate: 'Kate',
} as const
export const GIT_CLIENTS = {
  vscode: 'VS Code', fork: 'Fork', gitkraken: 'GitKraken', tower: 'Tower', 'sublime-merge': 'Sublime Merge',
  'github-desktop': 'GitHub Desktop', sourcetree: 'Sourcetree',
} as const
/** `system`: Terminal on macOS, and the default terminal of the desktop on Linux. */
export const TERMINALS = {
  system: 'Terminal of the system', iterm: 'iTerm2', ghostty: 'Ghostty', warp: 'Warp',
  'windows-terminal': 'Windows Terminal', powershell: 'PowerShell', cmd: 'Command Prompt',
  'gnome-terminal': 'GNOME Terminal', ptyxis: 'Ptyxis', konsole: 'Konsole',
} as const
export type EditorId = keyof typeof EDITORS
export type GitClientId = keyof typeof GIT_CLIENTS
export type TerminalId = keyof typeof TERMINALS

/** Uses the command of the user. */
export const CUSTOM = 'custom'

/** The applications on this computer, in the order of the lists above. */
export interface FoundApps {
  editors: EditorId[]
  git_clients: GitClientId[]
  terminals: TerminalId[]
  /** The terminal without a choice of the user. */
  terminal: TerminalId | null
}

const ids = <T extends object>(names: T) => [...Object.keys(names), CUSTOM] as [keyof T & string, ...(keyof T & string)[], typeof CUSTOM]
export const EDITOR_CHOICES = ids(EDITORS)
export const GIT_CLIENT_CHOICES = ids(GIT_CLIENTS)
export const TERMINAL_CHOICES = ids(TERMINALS)
