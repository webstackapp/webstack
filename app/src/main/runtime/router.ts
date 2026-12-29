// Runs the front router (functional spec 7.1, architecture.md 8). Caddy runs
// while the app runs, so a stopped project still gets a page.
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { HelperStatus } from '@shared/rpc/HelperStatus'
import type { PortCheckResult } from '@shared/rpc/PortCheckResult'
import type { PortsAcquireResult } from '@shared/rpc/PortsAcquireResult'
import type { ProcRunResult } from '@shared/rpc/ProcRunResult'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import { AppError } from '@shared/result'
import type { RouterStatus } from '@shared/status'
import type { Builds } from '../builds'
import { CompanionError } from '../companion/client'
import { caddyfile, type RouterAdmin, type RouterListen, type RouterSite } from '../config/caddy'
import type { StartTarget } from '../config/types'
import { logLimits } from '../logs/limits'
import type { ProjectRegistry } from '../projects/registry'
import type { DataFolder } from '../storage/data-folder'
import type { SettingsStore } from '../storage/settings'
import { baseEnv } from './env'
import { lastLine, projectCert, socketFolder, socketPath, writeChanged } from './files'
import { portHolder, PortWait } from './port-wait'
import type { Companion } from './runner'

export const ROUTER_ID = 'router/caddy'
const STARTS_AGAIN = 'The router starts when the port is free.'
const inUse = (port: number, check: PortCheckResult): string => `Port ${port} is in use by ${portHolder(check)}. ${STARTS_AGAIN}`

/** Caddy writes JSON. Gives the message in it, if it can be the reason of an end. */
function caddyMessage(line: string | null): string | null {
  try {
    const { level, msg, error } = JSON.parse(line ?? '') as { level?: string; msg?: string; error?: string }
    if (level === 'info' || level === 'debug') return null
    return [msg, error].filter(Boolean).join(': ') || line
  } catch {
    return line
  }
}

/** Used when this user may not open the ports of the settings (SYS-5). */
const HIGH_PORTS = { http: 8080, https: 8443 }

export interface RouterOptions {
  companion: Companion
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  builds: Builds
  /** The "Start" button of the pages. */
  startButton?: { target: StartTarget | null }
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

/** Some systems have IPv6 off. Caddy does not start with an address that it cannot open. */
function hasIpv6(): boolean {
  return Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === '::1'))
}

/** A free port that the system chooses. */
export async function anyPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Sends a config to the admin port of Caddy. Gives the error, or null. */
export function load(port: number, secret: string, config: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const headers = { Host: secret, 'Content-Type': 'text/caddyfile', 'Content-Length': Buffer.byteLength(config), 'Cache-Control': 'must-revalidate' }
    const req = request({ host: '127.0.0.1', port, path: '/load', method: 'POST', headers, agent: false, timeout: 30_000 }, (res) => {
      let body = ''
      res.setEncoding('utf8').on('data', (text: string) => (body += text))
      res.on('end', () => resolve(res.statusCode === 200 ? null : body.trim())).on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('Caddy did not answer.'))).on('error', reject)
    req.end(config)
  })
}

export class Router extends EventEmitter<{ status: [RouterStatus] }> {
  /** Projects that are up. */
  private readonly up = new Map<string, { tls: number | null; ipv6: ReadonlySet<string> }>()
  /** Projects that start now. Their page says so (WEB-7). */
  private readonly starting = new Set<string>()
  private readonly platform: NodeJS.Platform
  private listen: RouterListen | null = null
  private admin: RouterAdmin
  private state: RouterStatus['state'] = 'stopped'
  private detail: string | null = null
  /** The config that Caddy has. */
  private active: string | null = null
  private last: Promise<void> = Promise.resolve()
  private next: Promise<void> | null = null
  private settled: (() => void) | null = null
  private stopping = false
  /** The app quits. */
  private closing = false
  /** For the ports of the settings, if a different program has one. */
  private readonly wait: PortWait

  constructor(private readonly o: RouterOptions) {
    super()
    this.platform = o.platform ?? process.platform
    this.admin = { socket: socketPath({ run: o.data.run, name: 'caddy-admin', env: process.env, uid: process.getuid?.() ?? 0 }) }
    o.companion.on('event', (method, params) => {
      if (method === 'proc.state') this.onState(params as ProcStateEvent)
    })
    this.wait = new PortWait((host, port) => o.companion.call('port.check', { host, port }), () => ['127.0.0.1', ...(hasIpv6() ? ['::1'] : [])])
    o.companion.on('exit', () => {
      this.wait.end()
      this.settled?.()
      this.up.clear()
      this.starting.clear()
      this.set('stopped', 'The companion stopped.')
    })
    o.projects.on('change', () => void this.sync())
  }

  status(): RouterStatus {
    const { http, https } = this.listen ?? { http: null, https: null }
    return { state: this.state, http, https, detail: this.detail }
  }

  /** The public ports, for the project servers and for URLs. */
  ports(): { http: number; https: number } {
    const { http_port, https_port } = this.o.settings.get().network
    return this.listen ?? { http: http_port, https: https_port }
  }

  /** Starts Caddy, if it is installed and does not run. */
  start(): Promise<void> {
    return this.queue(async () => {
      this.wait.end()
      if (this.state === 'running') return
      const caddy = this.o.builds.caddy()
      if (!caddy) return this.set('stopped', 'Caddy is not installed.')
      try {
        await this.stopChild()
        if (this.platform === 'win32') this.admin = { port: await anyPort(), secret: randomBytes(24).toString('hex') }
        this.listen = await this.choosePorts()
        const text = this.config(this.listen)
        await writeChanged({ [this.file]: text })
        const settled = new Promise<void>((resolve) => (this.settled = resolve))
        this.set('starting', null)
        await this.o.companion.call('proc.start', this.spec(caddy.exe))
        await settled
        this.active = text
      } catch (e) {
        this.set('failed', (e as Error).message)
        const { http_port, https_port } = this.o.settings.get().network
        if (e instanceof AppError && e.code === 'PORT_IN_USE') this.wait.start(ROUTER_ID, [http_port, https_port], () => void this.start())
      } finally {
        this.settled = null
      }
    })
  }

  /** For changed ports. */
  restart(): Promise<void> {
    this.state = 'stopped'
    return this.start()
  }

  /**
   * This user has more rights now. Restarts the router if it does not use the
   * ports of the settings. Returns true if the ports changed.
   */
  async retryPorts(): Promise<boolean> {
    const { http_port, https_port } = this.o.settings.get().network
    const { http, https } = this.ports()
    const right = http === http_port && https === https_port
    if (right && this.state === 'running') return false
    await this.restart()
    return !right
  }

  /** The helper is gone. Restarts the router if it has sockets of the helper. Returns true if the ports changed. */
  async leaveHelper(): Promise<boolean> {
    if (!this.listen?.sockets) return false
    const { http, https } = this.ports()
    await this.restart()
    const now = this.ports()
    return now.http !== http || now.https !== https
  }

  /** The companion stops Caddy when the app quits. That is not a failure. */
  close(): void {
    this.closing = true
    this.wait.end()
  }

  /** The project starts, but does not answer yet. */
  async startProject(id: string): Promise<void> {
    this.starting.add(id)
    await this.sync()
  }

  /**
   * The project answers now, so its hostnames go to its server. `tls` is a port
   * of the server that gets the HTTPS requests over TLS. `ipv6` has the
   * processes that listen only on `::1`.
   */
  async addProject(id: string, tls: number | null, ipv6: ReadonlySet<string>): Promise<void> {
    this.starting.delete(id)
    this.up.set(id, { tls, ipv6 })
    if (this.state === 'stopped' || this.state === 'failed') await this.start()
    await this.sync()
  }

  async removeProject(id: string): Promise<void> {
    const known = [this.up.delete(id), this.starting.delete(id)]
    if (known.includes(true)) await this.sync()
  }

  /**
   * Gives Caddy the current config. Calls that wait use one reload.
   * `force` is for new certificates in the same files.
   */
  sync(force = false): Promise<void> {
    if (force) this.active = null
    this.next ??= this.queue(async () => {
      this.next = null
      await this.reload().catch((e: Error) => this.set(this.state, e.message))
    })
    return this.next
  }

  private queue(work: () => Promise<void>): Promise<void> {
    this.last = this.last.then(work)
    return this.last
  }

  private get file(): string {
    return join(this.o.data.path, 'config', 'caddy', 'Caddyfile')
  }

  private async reload(): Promise<void> {
    if (this.state !== 'running' || !this.listen) return
    const caddy = this.o.builds.caddy()
    const text = this.config(this.listen)
    if (!caddy || text === this.active) return
    await writeChanged({ [this.file]: text })
    const why = await this.send(caddy.exe, text)
    if (why !== null) {
      // Caddy keeps its config. A restart must not read the bad one.
      if (this.active !== null) await writeChanged({ [this.file]: this.active })
      throw new Error(`The router did not accept its new config. ${why}`)
    }
    this.active = text
    if (this.detail) this.set('running', null)
  }

  /** Gives the reason if Caddy does not accept the config, or null. */
  private async send(exe: string, text: string): Promise<string | null> {
    if ('port' in this.admin) return load(this.admin.port, this.admin.secret, text).catch((e: Error) => e.message)
    const r = await this.o.companion.call<ProcRunResult>('proc.run', {
      ...this.command(exe, 'reload', '--force', '--address', `unix/${this.admin.socket}`),
      timeout_ms: 30_000,
    })
    return r.exit_code === 0 ? null : (r.stderr.trim().split('\n').at(-1) ?? '')
  }

  private config(listen: RouterListen): string {
    return caddyfile({
      platform: this.platform,
      admin: this.admin,
      storage: join(this.o.data.path, 'config', 'caddy', 'storage'),
      listen,
      start: this.o.startButton?.target ?? null,
      sites: this.o.projects.all().map((p): RouterSite => ({
        id: p.id,
        name: p.name,
        hostnames: p.hostnames,
        https: p.https,
        cert: projectCert(this.o.data, p.id),
        starting: this.starting.has(p.id),
        server: this.up.has(p.id)
          ? { name: p.server.type === 'nginx' ? 'nginx' : 'Apache', port: p.server.port, tls: this.up.get(p.id)!.tls }
          : null,
        processes: p.commands.flatMap(({ id, name, serves_http: http }) =>
          http?.hostname ? [{ name, hostname: http.hostname, address: `${this.up.get(p.id)?.ipv6.has(id) ? '[::1]' : '127.0.0.1'}:${http.port}` }] : [],
        ),
      })),
    })
  }

  private command(exe: string, command: string, ...args: string[]): Pick<ProcStart, 'argv' | 'cwd' | 'env' | 'env_clear'> {
    const dir = join(this.o.data.path, 'config', 'caddy')
    return {
      argv: [exe, command, '--config', this.file, '--adapter', 'caddyfile', ...args],
      cwd: dir,
      env: { ...baseEnv(this.o.env ?? process.env, this.platform), XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
      env_clear: true,
    }
  }

  private spec(exe: string): ProcStart {
    return {
      id: ROUTER_ID,
      group: 'router',
      ...this.command(exe, 'run'),
      log: { file: this.log, ...logLimits(this.o.settings.get()) },
      stop: this.platform === 'win32' ? { method: 'terminate', timeout_ms: 10_000 } : { method: 'signal', signal: 'TERM', timeout_ms: 10_000 },
      restart: { policy: 'always', max_retries: 5, backoff_ms: [500, 1000, 2000, 5000, 10_000] },
      // The sockets of the helper accept connections before Caddy runs.
      ...(this.listen!.sockets && 'socket' in this.admin
        ? { sockets: true, ready: { unix: this.admin.socket, timeout_ms: 10_000 } }
        : { ready: { tcp: `127.0.0.1:${this.listen!.http}`, timeout_ms: 10_000 } }),
    }
  }

  private get log(): string {
    return join(this.o.data.path, 'logs', 'router', 'caddy.log')
  }

  private async stopChild(): Promise<void> {
    if (this.platform !== 'win32' && 'socket' in this.admin) {
      await socketFolder(this.admin.socket, this.o.data.run, process.getuid?.() ?? 0)
    }
    const gone = new Promise<void>((resolve) => (this.settled = resolve))
    this.stopping = true
    try {
      await this.o.companion.call('proc.stop', { id: ROUTER_ID })
      await gone
    } catch {
      // It does not run.
    } finally {
      this.stopping = false
    }
  }

  private async choosePorts(): Promise<RouterListen> {
    const { http_port, https_port } = this.o.settings.get().network
    const sockets = await this.acquire(http_port, https_port)
    if (sockets) return { http: http_port, https: https_port, ipv6: hasIpv6(), sockets }
    const http = await this.choosePort(http_port, HIGH_PORTS.http, null)
    return { http, https: await this.choosePort(https_port, HIGH_PORTS.https, http), ipv6: hasIpv6() }
  }

  /** Sockets from the helper, or null if Caddy must open its ports itself. */
  private async acquire(http: number, https: number): Promise<RouterListen['sockets'] | null> {
    try {
      const { mode, map } = await this.o.companion.call<PortsAcquireResult>('ports.acquire', { http, https })
      return mode === 'helper' ? map.map(({ fd, port }) => ({ fd, port })) : null
    } catch (e) {
      // Without the helper, the router uses high ports (SYS-5). With it, the
      // user expects the ports of the settings and must know who has them.
      if (!(e instanceof CompanionError) || e.rpc.data.code !== 'PORT_IN_USE') return null
      const helper = await this.o.companion.call<HelperStatus>('helper.status')
      if (!helper.responding) return null
      const { message, data } = e.rpc
      throw new AppError('PORT_IN_USE', `${message[0]?.toUpperCase()}${message.slice(1)}${data.detail ? ` by ${data.detail}` : ''}. ${STARTS_AGAIN}`, { cause: e })
    }
  }

  /** The port of the settings, or a high port if this user may not open it. */
  private async choosePort(wanted: number, high: number, not: number | null): Promise<number> {
    const check = await this.check(wanted)
    if (check.free) return wanted
    if (!check.denied) {
      throw new AppError('PORT_IN_USE', inUse(wanted, check))
    }
    for (let port = high; port < high + 100; port++) {
      if (port === not || !(await this.check(port)).free) continue
      console.warn(`router: this user may not open port ${wanted}, so the router uses port ${port}.`)
      return port
    }
    throw new Error(`Ports ${high} to ${high + 99} are in use.`)
  }

  private async check(port: number): Promise<PortCheckResult> {
    const v4 = await this.o.companion.call<PortCheckResult>('port.check', { host: '127.0.0.1', port })
    if (!v4.free || !hasIpv6()) return v4
    return this.o.companion.call<PortCheckResult>('port.check', { host: '::1', port })
  }

  private onState(ev: ProcStateEvent): void {
    if (ev.id !== ROUTER_ID || ev.state === 'starting' || ev.state === 'stopping') return
    if (ev.state === 'ready') {
      this.set('running', null)
      // Changes that came while Caddy did not run.
      void this.sync()
    } else if (!this.stopping && !this.closing) {
      const line = ev.state === 'running' ? null : caddyMessage(lastLine(this.log))
      this.set('failed', [ev.detail ?? 'Caddy stopped.', line].filter(Boolean).join(' '))
      if (ev.state !== 'running') void this.findPort(ev.state === 'failed')
    }
    this.settled?.()
  }

  /** Caddy ended while it had its ports. A different program can take one before Caddy starts again. `last`: it does not start again by itself. */
  private async findPort(last: boolean): Promise<void> {
    // The helper keeps its sockets open.
    if (!this.listen || this.listen.sockets) return
    const { http, https } = this.listen
    for (const port of [http, https]) {
      const check = await this.check(port).catch(() => null)
      if (!check || check.free || check.denied) continue
      if (this.state !== 'failed' || this.closing) return
      this.set('failed', inUse(port, check))
      if (last) this.wait.start(ROUTER_ID, [http, https], () => void this.start())
      return
    }
  }

  private set(state: RouterStatus['state'], detail: string | null): void {
    if (state === this.state && detail === this.detail) return
    this.state = state
    this.detail = detail
    this.emit('status', this.status())
  }
}
