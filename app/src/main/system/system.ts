// The changes that the app makes to the system: the block in the hosts file
// (functional spec 8.2) and the helper (section 15). The companion does the
// work. This class decides what must be there, and keeps the state for the UI.
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { z } from 'zod'
import { allHostnames } from '@shared/project'
import { AppError } from '@shared/result'
import type { HelperStatus } from '@shared/rpc/HelperStatus'
import type { HostsEntry } from '@shared/rpc/HostsEntry'
import type { HostsState } from '@shared/rpc/HostsState'
import type { HostsStatus, SystemStatus } from '@shared/status'
import { CompanionError } from '../companion/client'
import type { ProjectRegistry } from '../projects/registry'
import type { Companion } from '../runtime/runner'
import type { DataFolder } from '../storage/data-folder'
import { readJson, writeJson } from '../storage/json-file'
import type { SettingsStore } from '../storage/settings'

const appliedSchema = z.object({ schema: z.literal(1), hosts: z.array(z.string()) })

export interface SystemOptions {
  companion: Companion
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
}

export class System extends EventEmitter<{ status: [SystemStatus] }> {
  /** Projects that are up. */
  private readonly up = new Set<string>()
  private helper: HelperStatus | null = null
  private hosts: HostsStatus = { state: 'ok', missing: [], detail: null }
  private last: Promise<void> = Promise.resolve()
  private next: Promise<void> | null = null
  private repairNext = false
  /** The file has the hostnames, but Windows does not find one of them. */
  private unknown = false

  constructor(private readonly o: SystemOptions) {
    super()
    o.companion.on('exit', () => this.up.clear())
    o.projects.on('change', () => void this.sync())
  }

  status(): SystemStatus {
    return { helper: this.helper, hosts: this.hosts }
  }

  /** Reads the state again. Something else can change it at any time. */
  async refresh(): Promise<SystemStatus> {
    // The state of the hosts file depends on the helper.
    await this.readHelper()
    await this.sync()
    return this.status()
  }

  /** The project starts, so its hostnames must resolve. A problem does not stop the start (SYS-5). */
  addProject(id: string): Promise<void> {
    this.up.add(id)
    return this.sync()
  }

  async removeProject(id: string): Promise<void> {
    if (this.up.delete(id)) await this.sync()
  }

  /**
   * Makes the block equal to the hostnames of the projects. If the hostnames
   * did not change but the block did, something else changed it. Then only
   * `repair` writes it, because the user decides (DOM-14). Calls that wait use
   * one run.
   */
  sync(repair = false): Promise<void> {
    this.repairNext ||= repair
    this.next ??= this.last = this.last.then(async () => {
      this.next = null
      const force = this.repairNext
      this.repairNext = false
      this.setHosts(await this.write(force).catch((e: Error) => ({ state: 'failed' as const, missing: [], detail: explain(e) })))
    })
    return this.next
  }

  /** Shows one admin dialog. */
  async install(): Promise<void> {
    await this.change('helper.install')
    await this.sync(true)
  }

  /** Removes the helper with all its changes, and the hosts block. */
  async uninstall(): Promise<void> {
    const { state } = this.hosts
    try {
      await this.change('helper.uninstall')
    } catch (e) {
      // On Windows, the block goes before the dialog that the user can refuse. The permission is still there, so the hostnames must work.
      if (state === 'ok') await this.sync(true)
      throw e
    }
    await this.remember([])
    await this.sync()
  }

  /** The app quits, so all projects stop. Returns false if there is nothing to do. */
  close(): Promise<void> | false {
    const leaves = [...this.up].some((id) => this.o.projects.all().some((p) => p.id === id && p.hosts_mode === 'remove'))
    if (!leaves) return false
    this.up.clear()
    return this.sync()
  }

  private get file(): string {
    return join(this.o.data.run, 'hosts.json')
  }

  /** The hostnames that the app wrote last, null if it never did. */
  private async applied(): Promise<string[] | null> {
    const options = { schema: appliedSchema, version: 1, migrations: {}, backups: this.o.data.backups }
    // Without the file the app writes the block again.
    return (await readJson(this.file, options).catch(() => null))?.hosts ?? null
  }

  private async remember(hosts: string[]): Promise<void> {
    if (String(await this.applied()) !== String(hosts)) await writeJson(this.file, { schema: 1, hosts })
  }

  private wanted(): string[] {
    const projects = this.o.projects.all().filter((p) => p.hosts_mode === 'keep' || (p.hosts_mode === 'remove' && this.up.has(p.id)))
    return projects.flatMap(allHostnames).sort()
  }

  private async write(repair: boolean): Promise<HostsStatus> {
    const on = this.o.settings.get().network.hosts_file
    const applied = await this.applied()
    const done: HostsStatus = { state: on ? 'ok' : 'off', missing: [], detail: null }
    // A block from another data folder stays.
    if (!on && !applied?.length) return done

    const wanted = on ? this.wanted() : []
    // The same for a data folder that never had hostnames, for example of a second start with `WEBSTACK_DATA`.
    if (!applied && !wanted.length) return done
    const now = await this.o.companion.call<HostsState>('hosts.read')
    const present = now.entries.filter((e) => e.v4 && e.v6).map((e) => e.host).sort()
    if (!this.unknown && now.block_ok && present.length === now.entries.length && String(present) === String(wanted)) {
      await this.remember(wanted)
      return done
    }
    // Browsers resolve these without the hosts file.
    const missing = wanted.filter((h) => !present.includes(h) && !h.endsWith('.localhost'))
    if (!repair && !this.unknown && applied && String(applied) === String(wanted)) {
      // Without the helper, its removal or a different user is the cause.
      const gone = this.helper?.responding === false && missing.length > 0
      return { state: gone ? 'denied' : 'changed', missing, detail: null }
    }
    try {
      const entries = wanted.map((host): HostsEntry => ({ host, v4: true, v6: true }))
      await this.o.companion.call('hosts.apply', { entries })
      this.unknown = false
    } catch (e) {
      this.unknown = errorCode(e) === 'TOOL_FAILED'
      const denied = ['HELPER_MISSING', 'PERMISSION_DENIED'].includes(errorCode(e) ?? '')
      // Then the file has all hostnames, and `detail` names the unknown one.
      if (!denied) return { state: 'failed', missing: this.unknown ? [] : missing, detail: explain(e as Error) }
      return missing.length > 0 ? { state: 'denied', missing, detail: null } : done
    }
    await this.remember(wanted)
    return done
  }

  private async change(method: 'helper.install' | 'helper.uninstall'): Promise<void> {
    try {
      await this.o.companion.call(method)
    } catch (e) {
      throw new AppError(errorCode(e) === 'CANCELLED' ? 'CANCELLED' : 'COMPANION', explain(e as Error))
    } finally {
      await this.readHelper()
    }
  }

  private async readHelper(): Promise<void> {
    const helper = await this.o.companion.call<HelperStatus>('helper.status').catch(() => null)
    if (JSON.stringify(helper) === JSON.stringify(this.helper)) return
    this.helper = helper
    this.emit('status', this.status())
  }

  private setHosts(hosts: HostsStatus): void {
    if (JSON.stringify(hosts) === JSON.stringify(this.hosts)) return
    this.hosts = hosts
    this.emit('status', this.status())
  }
}

export function errorCode(e: unknown): string | null {
  return e instanceof CompanionError ? e.rpc.data.code : null
}

/** A sentence for the UI. */
export function explain(e: Error): string {
  if (!(e instanceof CompanionError)) return e.message
  const { message, data } = e.rpc
  return `${message[0]?.toUpperCase()}${message.slice(1)}.${data.detail ? ` ${data.detail}` : ''}`
}
