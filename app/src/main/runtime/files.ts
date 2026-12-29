// File work around a project start: sockets, logs of the programs, and
// generated files.
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import { SHIM_GROUPS } from '@shared/tools'
import type { LogLimits } from '../logs/limits'
import type { DataFolder } from '../storage/data-folder'
import { writeFileAtomic } from '../storage/json-file'

/** macOS allows 104 bytes with the final zero, Linux 108. */
const MAX_SOCKET = 103

export interface SocketOptions {
  /** `<data>/run`. */
  run: string
  name: string
  env: NodeJS.ProcessEnv
  uid: number
}

/**
 * Path of a Unix socket. If the data folder has a long path, the socket goes
 * to a private temporary folder. Its name then depends on the data folder, so
 * two data folders do not share a socket.
 */
export function socketPath({ run, name, env, uid }: SocketOptions): string {
  const path = join(run, `${name}.sock`)
  if (Buffer.byteLength(path) <= MAX_SOCKET) return path
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 20)
  return join(env['XDG_RUNTIME_DIR'] || tmpdir(), `webstack-${uid}`, `${hash}.sock`)
}

/**
 * Makes the folder of a socket. The data folder is private. Other users can
 * write next to the temporary folder, so that one gets a check.
 */
export async function socketFolder(socket: string, run: string, uid: number): Promise<void> {
  const dir = dirname(socket)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (dir === run) return
  const s = await lstat(dir)
  if (!s.isDirectory() || s.uid !== uid || (s.mode & 0o077) !== 0) {
    throw new Error(`The folder "${dir}" is not private to this user.`)
  }
}

/** The certificate of a project (TLS), null if the files do not exist. */
export function projectCert(data: DataFolder, id: string): { cert: string; key: string } | null {
  const dir = data.projectCerts(id)
  const files = { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') }
  return existsSync(files.cert) && existsSync(files.key) ? files : null
}

/** Changes when the certificate changes. */
export async function fingerprint(cert: string): Promise<string> {
  return createHash('sha256').update(await readFile(cert)).digest('hex').slice(0, 16)
}

/** Rotates a log that a program writes itself. The program must not run. */
export async function rotate(file: string, { max_bytes, keep }: LogLimits): Promise<void> {
  const size = await stat(file).then((s) => s.size, () => 0)
  if (size < max_bytes) return
  await rm(`${file}.${keep}`, { force: true })
  for (let i = keep - 1; i >= 1; i--) await rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => undefined)
  await rename(file, `${file}.1`)
}

/** The folders for temporary files, PHP sessions and logs. */
export async function makeFolders(runDir: string, logDir: string): Promise<void> {
  for (const dir of [runDir, join(runDir, 'tmp'), join(runDir, 'sessions'), logDir]) await mkdir(dir, { recursive: true, mode: 0o700 })
}

/** Lines that say that a server is ready do not say why it stopped. */
const READY = /ready (for|to accept) connections|^Version: '/i
/** MariaDB writes this after each check of its port. */
const PORT_CHECK = /\[Warning\] Aborted connection \d+ .*'unauthenticated'/
/** The line that `noteRestart` writes. It is not output of the program. */
const NOTE = /^[\d/]+ [\d:]+ \[notice\] Webstack: /
/** SIGKILL and SIGTERM come from outside, so the log has no reason. */
const FROM_OUTSIDE = [9, 15]

const howStopped = (ev: ProcStateEvent): string => (ev.signal != null ? `signal ${ev.signal}` : `exit code ${ev.exit_code ?? 'unknown'}`)

/** The start of a line of a database server: the time, the process and similar. */
const PREFIX = /^.*?(?=\[ERROR\]|FATAL:|ERROR:|LOG:)/

/**
 * The line of the last run that says why a server stopped. The database servers
 * write more lines after it, which do not help.
 */
export function reason(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim())
  const run = lines.slice(lines.findLastIndex((l) => NOTE.test(l) || READY.test(l)) + 1).slice(-20)
  // Valkey and Redis: the line of the config is before the last line.
  const config = run.findLastIndex((l) => l.includes('FATAL CONFIG FILE ERROR'))
  if (config >= 0) return run.slice(config + 1).filter(Boolean).join(' ') || null
  // They look for the modules of settings that they do not know, and name them before the last line.
  const unknown = run.flatMap((l) => / # >>> (.+)$/.exec(l)?.[1] ?? [])
  // The log has them one time for each start.
  if (unknown.length) return `Unknown settings: ${[...new Set(unknown)].join(', ')}`
  // PostgreSQL names the line of its config in the lines before the last one.
  const setting = /\b(LOG|ERROR|FATAL):.* in file ".*" line \d+|\[ERROR\].*unknown (variable|option)/
  const line = run.findLast((l) => setting.test(l)) ?? run.findLast((l) => l.includes('[ERROR]') && !/\] Aborting\.?$/.test(l))
  return line ? line.replace(PREFIX, '') : null
}

/** Windows found no library that the program needs (`STATUS_DLL_NOT_FOUND`). */
const NO_LIBRARY = 0xc0000135 | 0

/** The end of a process in words, with the line of its log that says why. */
export function whyStopped(ev: ProcStateEvent, spec: ProcStart | null | undefined): string {
  const file = !FROM_OUTSIDE.includes(ev.signal ?? 0) && spec?.log ? (spec.log.stderr_file ?? spec.log.file) : null
  const text = file && lastLine(file, PORT_CHECK)
  const line = (file && reason(tail(file))) || (text && !READY.test(text) && !NOTE.test(text) ? text : null)
  // The companion tried it some times (RESTART).
  const end = ev.state === 'failed' ? ' It does not start again by itself.' : ''
  if (ev.exit_code === NO_LIBRARY) return 'A library of Windows that the program needs is missing, for example the Visual C++ runtime. To install it, open System. Then start the program again.'
  return `Stopped with ${howStopped(ev)}.${end}${ev.detail ? ` ${ev.detail}` : ''}${line ? ` ${line}` : ''}`
}

const NODE_PROGRAM = new RegExp(String.raw`(?<![\w./\\-])(${SHIM_GROUPS.node.join('|')})(?![\w./\\-])`)

/**
 * The program of Node that a command did not find, or null. The shell names it
 * in the last lines, in the language of the system.
 */
export function missingNode(ev: ProcStateEvent, spec: ProcStart | null | undefined, platform: NodeJS.Platform): string | null {
  const windows = platform === 'win32'
  if (!spec?.log || !ev.exit_code || (!windows && ev.exit_code !== 127)) return null
  const lines = tail(spec.log.file).split(/\r?\n/).filter((l) => l.trim() && !NOTE.test(l))
  const name = NODE_PROGRAM.exec(lines.slice(windows ? -2 : -1).join('\n'))?.[1]
  if (!name) return null
  const folders = (spec.env?.['PATH'] ?? '').split(delimiter).filter(Boolean)
  const files = windows ? ['.exe', '.cmd', '.bat'].map((end) => name + end) : [name]
  return folders.some((dir) => files.some((f) => existsSync(join(dir, f)))) ? null : name
}

/** Writes to the output of a process that the companion starts it again. The log viewer reads the time of the line. */
export function noteRestart(file: string, ev: ProcStateEvent): void {
  if (!existsSync(file)) return
  const now = new Date()
  const two = (n: number): string => String(n).padStart(2, '0')
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(two).join('/')
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(':')
  try {
    // The last line of the program can have no end.
    const start = /[^\n]/.test(readEnd(file, 1)) ? '\n' : ''
    appendFileSync(file, `${start}\u001b[2m${date} ${time} [notice] Webstack: stopped with ${howStopped(ev)}, starts again.\u001b[22m\n`)
  } catch (e) {
    console.error((e as Error).message)
  }
}

/** The end of a log, without colours. */
const tail = (file: string): string => stripVTControlCharacters(readEnd(file, 4096)).trimEnd()

function readEnd(file: string, bytes: number): string {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return ''
  }
  try {
    const { size } = fstatSync(fd)
    const buf = Buffer.alloc(Math.min(size, bytes))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** The last line of a log, to say why a program stopped. */
export const lastLine = (file: string, not?: RegExp): string | null =>
  tail(file).split(/\r?\n/).findLast((line) => !not?.test(line))?.trim() || null

/** The packages that pnpm did not install completely, because the project does not allow their install scripts. */
export function blockedBuilds(file: string): string[] {
  const list = /ERR_PNPM_IGNORED_BUILDS[^]*Ignored build scripts: (.+)/.exec(tail(file))?.[1] ?? ''
  // The names go into a command line.
  return list.split(',').flatMap((p) => /^((?:@\w[\w.-]*\/)?\w[\w.-]*)@/.exec(p.trim())?.[1] ?? [])
}

/** Writes the files that changed. Returns the old content of each one, null for a new file. */
export async function writeChanged(files: Record<string, string>, mode?: number): Promise<Map<string, string | null>> {
  const old = new Map<string, string | null>()
  for (const [path, text] of Object.entries(files)) {
    const before = await readFile(path, 'utf8').catch(() => null)
    if (before === text) continue
    old.set(path, before)
    await writeFileAtomic(path, text, mode)
  }
  return old
}

export async function restore(old: Map<string, string | null>): Promise<void> {
  for (const [path, text] of old) {
    if (text === null) await rm(path, { force: true })
    else await writeFileAtomic(path, text)
  }
}
