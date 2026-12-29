// Starts the app again after it quits.
import { spawn } from 'node:child_process'
import { app } from 'electron'
import { userEnv } from '../apps/start'
import { AT_LOGIN } from './login-item'

/** Waits for the end of the process `$1`, then starts the rest. */
const SCRIPT = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; shift; exec "$@"'

/** Call it immediately before the process ends. */
export function startAgain(): void {
  const args = process.argv.slice(1).filter((a) => a !== AT_LOGIN)
  if (process.platform !== 'linux') return app.relaunch({ args })
  // On Linux, `relaunch` starts a process that cannot get more rights, so
  // `pkexec` fails in it. And the program of an AppImage is in a
  // temporary folder, which goes with the process: the image mounts it again.
  const program = process.env['APPIMAGE'] ?? process.execPath
  spawn('/bin/sh', ['-c', SCRIPT, 'sh', String(process.pid), program, ...args], { detached: true, stdio: 'ignore', cwd: '/', env: userEnv(process.env) }).unref()
}
