// JSON-RPC client for the companion supervisor (architecture.md 6).
// One JSON object per line on the child's stdin/stdout. stderr is the
// companion log. When the app quits, stdin closes and the supervisor stops
// all children. The app waits for its end.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import type { HelloResult } from '@shared/rpc/HelloResult'
import type { RpcError } from '@shared/rpc/RpcError'

/** Must equal `webstack_rpc::PROTOCOL`. */
export const PROTOCOL = 1

export class CompanionError extends Error {
  constructor(readonly rpc: RpcError) {
    // This message is for the user and complete.
    super(rpc.data.code === 'PROGRAM_BLOCKED' ? rpc.message : `${rpc.data.code}: ${rpc.message}${rpc.data.detail ? ` (${rpc.data.detail})` : ''}`)
  }
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}

/** After the end of the companion, the system ends the app in this time. If it does not, the session continues. */
const SESSION_MS = 5000

export class CompanionClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private stopping = false
  /** The session ends, so the servers stop. To the rest of the app, that must not look like a problem. */
  private sessionEnds = false

  constructor(
    private readonly exe: string,
    private readonly args: string[] = ['supervise'],
    private readonly sessionMs = SESSION_MS,
  ) {
    super()
  }

  start(): void {
    // On Windows, Node puts a child in a job that ends it together with the app.
    // Then the servers have no time to stop if the app crashes.
    const detached = process.platform === 'win32'
    const child = spawn(this.exe, this.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached })
    this.child = child
    // The end of the companion rejects the requests.
    child.stdin.on('error', () => undefined)
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line))
    createInterface({ input: child.stderr }).on('line', (line) => this.emit('log', line))
    child.on('error', (err) => this.failAll(err))
    child.on('exit', (code, signal) => {
      this.child = null
      const tell = (): void => {
        this.sessionEnds = false
        this.failAll(new Error(`companion exited (code ${code}, signal ${signal})`))
        this.emit('exit', code, signal)
      }
      if (this.sessionEnds && !this.stopping) setTimeout(tell, this.sessionMs)
      else tell()
    })
  }

  /** Sends one request and waits for its response. */
  call<T>(method: string, params: unknown = {}): Promise<T> {
    const child = this.child
    if (!child || this.stopping) return Promise.reject(new Error('companion is not running'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  async hello(appVersion: string): Promise<HelloResult> {
    const r = await this.call<HelloResult>('hello', { protocol: PROTOCOL, app_version: appVersion })
    if (r.protocol !== PROTOCOL) throw new Error(`companion protocol ${r.protocol}, app ${PROTOCOL}`)
    this.emit('ready')
    return r
  }

  /** Closes stdin. The supervisor stops its children and exits. The result comes after its end. */
  async stop(): Promise<void> {
    this.stopping = true
    // To the rest of the app, the stop of a server must not look like a problem.
    this.removeAllListeners('event').removeAllListeners('exit')
    const child = this.child
    if (!child) return
    child.stdin.end()
    await new Promise((resolve) => child.once('exit', resolve))
  }

  private onLine(line: string): void {
    let msg: { id?: number | null; result?: unknown; error?: RpcError; method?: string; params?: unknown }
    try {
      msg = JSON.parse(line)
    } catch {
      this.emit('log', `bad line from companion: ${line}`)
      return
    }
    if (msg.method === 'session.end') this.sessionEnds = true
    if (msg.method) {
      if (!this.sessionEnds) this.emit('event', msg.method, msg.params)
      return
    }
    if (typeof msg.id !== 'number') {
      if (msg.error) this.emit('log', `companion error: ${msg.error.message}`)
      return
    }
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new CompanionError(msg.error))
    else p.resolve(msg.result)
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }
}
