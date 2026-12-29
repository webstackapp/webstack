// "Start Webstack when you sign in" (APP-12). The system keeps this setting,
// because the user can also change it there.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app } from 'electron'
import { AppError } from '@shared/result'
import { writeFileAtomic } from '../storage/json-file'

/** The system starts the app with this. macOS gives no options, but it tells the app. */
export const AT_LOGIN = '--at-login'

const WINDOWS = { args: [AT_LOGIN] }

/** The start file of the desktop (XDG autostart). */
function autostartFile(): string {
  const xdg = process.env['XDG_CONFIG_HOME']
  return join(xdg?.startsWith('/') ? xdg : join(app.getPath('home'), '.config'), 'autostart', 'webstack.desktop')
}

/** Quotes an argument for the key `Exec` of a desktop file. */
const quote = (arg: string): string => `"${arg.replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')}"`

/** `program`: the program in the package. The package gives its name to the icon. */
export function desktopFile(exe: string, program = exe): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Webstack',
    `Exec=${quote(exe)} ${AT_LOGIN}`,
    // The desktop ignores the file after the app is gone.
    `TryExec=${exe.replaceAll('\\', '\\\\')}`,
    `Icon=${basename(program)}`,
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

/** False: the user turned the start file off in the system, which can keep the file and set one of these keys. */
export function isTurnedOn(file: string): boolean {
  let group = ''
  const keys = new Map<string, string>()
  for (const line of file.split(/\r?\n/)) {
    if (line.startsWith('[')) group = line.trim()
    const [, key, value] = /^([\w-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? []
    if (group === '[Desktop Entry]' && key) keys.set(key, value ?? '')
  }
  return keys.get('Hidden') !== 'true' && keys.get('X-GNOME-Autostart-enabled') !== 'false'
}

/** After a login, macOS opens the apps in this time. */
const LOGIN_S = 120

/** The age of the process of the Dock, which starts with the session of the user. `output`: from `ps -xo etime=,comm=`. */
export function sessionAge(output: string): number | null {
  const age = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+\/System\/.*\/Dock$/m.exec(output)
  if (!age) return null
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = age.slice(1).map((n) => Number(n ?? 0))
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds
}

export async function startedAtLogin(): Promise<boolean> {
  if (process.platform !== 'darwin') return process.argv.includes(AT_LOGIN)
  const { wasOpenedAtLogin, openAtLogin } = app.getLoginItemSettings()
  if (wasOpenedAtLogin || !openAtLogin) return wasOpenedAtLogin
  // After a restart, macOS opens the apps that ran before. This is not a start by the login item, but the user sees no difference.
  const list = await new Promise<string>((resolve) => execFile('/bin/ps', ['-xo', 'etime=,comm='], (_, stdout) => resolve(stdout)))
  const age = sessionAge(list)
  return age !== null && age - process.uptime() < LOGIN_S
}

/** Null: this is a development build, which the system cannot start. */
export function startsAtLogin(): boolean | null {
  if (!app.isPackaged) return null
  if (process.platform === 'linux') {
    try {
      return isTurnedOn(readFileSync(autostartFile(), 'utf8'))
    } catch {
      return false
    }
  }
  if (process.platform === 'win32') {
    const { openAtLogin, launchItems } = app.getLoginItemSettings(WINDOWS)
    // `openAtLogin` compares the complete command. `args` does not have options such as `--at-login`.
    // The user can turn it off in the Task Manager.
    return openAtLogin && launchItems.some((i) => i.enabled)
  }
  return app.getLoginItemSettings().openAtLogin
}

export async function setStartAtLogin(on: boolean): Promise<void> {
  if (!app.isPackaged) throw new AppError('INVALID', 'A development build cannot start at login.')
  if (process.platform === 'linux') {
    // An AppImage runs from a temporary folder.
    if (on) await writeFileAtomic(autostartFile(), desktopFile(process.env['APPIMAGE'] ?? process.execPath, process.execPath), 0o644)
    else await rm(autostartFile(), { force: true })
    return
  }
  app.setLoginItemSettings({ openAtLogin: on, ...(process.platform === 'win32' && WINDOWS) })
  if (startsAtLogin() !== on) {
    throw new AppError('INVALID', process.platform === 'darwin' && app.getLoginItemSettings().status === 'requires-approval'
      ? 'macOS blocks this. Allow Webstack in System Settings > General > Login Items & Extensions.'
      : 'The system did not accept the change.')
  }
}
