// Starts a program of the user, which continues when Webstack ends.
import { spawn } from 'node:child_process'
import { AppError } from '@shared/result'

/** A program that fails does it in this time. */
const FAIL_MS = 1000

const APPIMAGE = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']

/** The environment of the user, without what the AppImage and Electron add for the app itself. */
export function userEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const dir = env['APPDIR']
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name === 'CHROME_DESKTOP' || APPIMAGE.includes(name)) continue
    if (!dir || !value.includes(dir)) out[name] = value
    else {
      const rest = value.split(':').filter((part) => !part.startsWith(dir))
      if (rest.some(Boolean)) out[name] = rest.join(':')
    }
  }
  return out
}

/** Splits a command into the program and its arguments. Quotes keep words together. No shell reads the values. */
export const splitCommand = (command: string): string[] => [...command.matchAll(/(?:[^\s"]+|"[^"]*")+/g)].map(([word]) => word.replaceAll('"', ''))

/** Puts the values in the words such as `{path}`. */
export const fill = (words: string[], values: Record<string, string>): string[] =>
  words.map((word) => word.replace(/\{(\w+)\}/g, (text, name: string) => values[name] ?? text))

export interface StartOptions {
  cwd?: string
  env?: Record<string, string>
  /** Windows: the arguments have their quotes, as `cmd.exe` needs them. */
  verbatim?: boolean
}

/** `what`: the program, for the error. */
export async function startProgram([program = '', ...args]: string[], what: string, { cwd, env, verbatim }: StartOptions = {}): Promise<void> {
  const failed = (why: string): AppError => new AppError('NOT_FOUND', `${what} does not start: ${why}`)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, {
      env: env ?? userEnv(process.env),
      // On Windows, a detached program and the programs that it starts ignore Ctrl+C.
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      ...(verbatim && { windowsVerbatimArguments: true, windowsHide: true }),
      ...(cwd !== undefined && { cwd }),
    })
    const timer = setTimeout(resolve, FAIL_MS)
    child.once('error', (e) => reject(failed(e.message)))
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code) reject(failed(`it stopped with exit code ${code}.`))
      else resolve()
    })
    child.unref()
  })
}
