// On Linux, the desktop decides if it shows tray icons. GNOME needs an extension for them.
import { execFile, spawn } from 'node:child_process'

const WATCHER = 'org.kde.StatusNotifierWatcher'
const LIMIT_MS = 2000

/** The desktop shows tray icons now. `busctl` is a part of systemd. */
export function hasTrayHost(): Promise<boolean> {
  const args = ['--user', 'get-property', WATCHER, '/StatusNotifierWatcher', WATCHER, 'IsStatusNotifierHostRegistered']
  return new Promise((resolve) => {
    execFile('busctl', args, { timeout: LIMIT_MS }, (error, stdout) => resolve(!error && stdout.trim() === 'b true'))
  })
}

/** Calls `look` when the program that shows tray icons starts, for example an extension of GNOME. Gives a function that stops this. */
export function watchTrayHost(look: () => void): () => void {
  const signals = [
    `type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${WATCHER}'`,
    `type='signal',interface='${WATCHER}',member='StatusNotifierHostRegistered'`,
  ]
  // `setpriv` is a part of util-linux. The kernel ends `busctl` when the app ends, also after a crash.
  const command = ['busctl', '--user', ...signals.map((s) => `--match=${s}`), 'monitor']
  const monitor = spawn('setpriv', ['--pdeathsig', 'TERM', ...command], { stdio: ['ignore', 'pipe', 'ignore'] })
  // Without it, the app looks again when the window closes.
  monitor.on('error', () => undefined)
  monitor.stdout.on('data', look)
  return () => {
    monitor.stdout.off('data', look)
    monitor.kill()
  }
}
