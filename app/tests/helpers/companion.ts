// A companion that starts nothing. Tests use it to check what the core asks
// for, on each platform.
import { EventEmitter } from 'node:events'
import { basename } from 'node:path'
import type { ErrorCode } from '@shared/rpc/ErrorCode'
import type { HostsEntry } from '@shared/rpc/HostsEntry'
import type { HostsState } from '@shared/rpc/HostsState'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import { CompanionError } from '../../src/main/companion/client'
import type { ServiceUsers } from '../../src/main/catalog/runtimes'
import { BlockedMail } from '../../src/main/runtime/blocked-mail'
import type { ProjectServices } from '../../src/main/runtime/runner'
import type { ClientPrograms } from '../../src/main/services/clients'
import type { DataFolder } from '../../src/main/storage/data-folder'

const fail = (code: ErrorCode, message: string, detail?: string) =>
  new CompanionError({ code: -32000, message, data: { code, ...(detail ? { detail } : {}) } })

export class FakeCompanion extends EventEmitter {
  readonly calls: [method: string, id: string][] = []
  readonly running = new Map<string, ProcStart>()
  readonly busyPorts = new Set<number>()
  /** Ports that only root can open. */
  readonly deniedPorts = new Set<number>()
  /** Processes that are not ready. The test sends their next state. */
  readonly slow = new Set<string>()
  /** Processes that end at once. */
  readonly broken = new Set<string>()
  /** Message of the config test, null if the config is valid. */
  configError: string | null = null
  /** What PHP prints when it reads its config. */
  phpOutput = ''
  helper = false
  /** The user closes the admin dialog. */
  cancel = false
  hosts: HostsState = { entries: [], block_ok: true }
  /** Windows does not find the hostnames, although the file has them. */
  unknownNames = false

  state(id: string, state: ProcStateEvent['state'], more: Partial<ProcStateEvent> = {}): void {
    this.emit('event', 'proc.state', { id, state, ...more })
  }

  take(): string[] {
    return this.calls.splice(0).map(([m, id]) => `${m} ${id}`.trim())
  }

  async call<T>(method: string, params?: unknown): Promise<T> {
    const p = (params ?? {}) as ProcStart & { port: number }
    if (method !== 'port.check' && method !== 'ports.acquire') this.calls.push([method, p.id ?? basename(p.argv?.[0] ?? '')])
    await Promise.resolve()
    return this.answer(method, p, params) as T
  }

  private answer(method: string, p: ProcStart & { port: number }, params: unknown): unknown {
    switch (method) {
      case 'hosts.read':
        return this.hosts
      case 'hosts.apply':
        if (!this.helper) throw fail('HELPER_MISSING', 'the helper is not installed or does not run')
        this.hosts = { entries: (params as { entries: HostsEntry[] }).entries, block_ok: true }
        if (this.unknownNames) throw fail('TOOL_FAILED', 'Windows does not find shop.test, although the hosts file has it')
        return { ok: true }
      case 'helper.status':
        return { installed: this.helper, responding: this.helper, outdated: false, other_user: false }
      case 'helper.install':
        if (this.cancel) throw fail('CANCELLED', 'admin rights were not given')
        this.helper = true
        return { ok: true }
      case 'helper.uninstall':
        this.hosts = { entries: [], block_ok: true }
        // Windows: the block goes before the dialog.
        if (this.cancel) throw fail('CANCELLED', 'admin rights were not given')
        this.helper = false
        return { ok: true }
      case 'ports.acquire': {
        const { http, https } = params as { http: number; https: number }
        for (const port of [https, http]) if (this.busyPorts.has(port)) throw fail('PORT_IN_USE', `port ${port} is in use`, '"httpd" (process 7)')
        if (![http, https].some((port) => this.deniedPorts.has(port))) return { mode: 'direct', map: [] }
        if (!this.helper) throw fail('HELPER_MISSING', 'the helper is not installed or does not run')
        return { mode: 'helper', map: [http, https].map((port, i) => ({ fd: 5 + i, addr: '127.0.0.1', port })) }
      }
      case 'port.check':
        if (this.deniedPorts.has(p.port)) return { free: false, denied: true }
        if (this.busyPorts.has(p.port)) return { free: false, denied: false, pid: 7, program: 'httpd' }
        return { free: true, denied: false }
      case 'proc.run':
        if (basename(p.argv[0]!) === 'php') return { exit_code: 0, stdout: '', stderr: this.phpOutput, timed_out: false }
        return { exit_code: this.configError ? 1 : 0, stdout: '', stderr: this.configError ?? '', timed_out: false }
      case 'proc.start':
        if (this.running.has(p.id)) throw new Error('ALREADY_RUNNING')
        this.state(p.id, 'starting')
        if (this.broken.has(p.id)) setImmediate(() => this.state(p.id, 'failed', { exit_code: 78 }))
        else {
          this.running.set(p.id, p)
          if (!this.slow.has(p.id)) setImmediate(() => this.state(p.id, 'ready'))
        }
        return { pid: 1 }
      case 'proc.stop':
        if (!this.running.delete(p.id)) throw new Error('NOT_FOUND')
        this.state(p.id, 'stopping')
        setImmediate(() => this.state(p.id, 'exited', { exit_code: 0 }))
        return { ok: true, stopping: [p.id] }
      case 'proc.reload':
        return { ok: true }
      default:
        throw new Error(`unknown method ${method}`)
    }
  }
}

/** For tests of projects without databases. */
export const NO_CLIENTS: ClientPrograms = { programs: [], missing: new Map(), files: {} }
export const NO_SERVICES: ProjectServices = { startProject: () => Promise.resolve(), stopProject: () => undefined, parts: () => [], mail: () => null, clients: () => NO_CLIENTS }
/** What PHP does without Mailpit. */
export const noMail = ({ data }: { data: DataFolder }, exe = '/webstack'): BlockedMail => new BlockedMail(data.run, exe)
export const NO_INSTANCES: ServiceUsers = { using: () => [], running: () => [], buildsChanged: () => undefined, updated: () => Promise.resolve(), packages: () => [] }
export const NO_SHIMS = { update: (): Promise<void> => Promise.resolve() }
