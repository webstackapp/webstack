// Keeps the shims correct: their folder and their index.
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { newestNode } from '@shared/tools'
import type { InstalledBuilds } from '../catalog/installed'
import { slashes } from '../config/quote'
import type { ProjectRegistry } from '../projects/registry'
import type { Environments } from '../runtime/environment'
import { writeChanged } from '../runtime/files'
import { npmPackage } from '../runtime/tools'
import type { DataFolder } from '../storage/data-folder'
import type { SettingsStore } from '../storage/settings'
import { removePowerShellScripts, writeShims } from './folder'
import { shimIndex, shimNames } from './index-file'

/** Changes that come together, such as the start of a project, use one update. */
const WAIT_MS = 100

export interface ShimsOptions {
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  builds: Pick<InstalledBuilds, 'lines' | 'node'>
  environments: Pick<Environments, 'project' | 'defaults'>
  /** The companion in the app. */
  companion: string
  platform?: NodeJS.Platform
}

export class Shims {
  private last: Promise<void> = Promise.resolve()
  private next: Promise<void> | null = null
  private timer: NodeJS.Timeout | null = null
  private started = false
  private readonly platform: NodeJS.Platform

  constructor(private readonly o: ShimsOptions) {
    this.platform = o.platform ?? process.platform
    o.projects.on('change', () => this.changed())
    o.settings.on('change', () => this.changed())
  }

  /** The companion is ready. Before that, the index of the last run stays, because the local CA is not known. */
  start(): Promise<void> {
    this.started = true
    return this.update()
  }

  /** Something that a shim can see has changed. */
  changed(): void {
    if (!this.started || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.update()
    }, WAIT_MS)
  }

  /** Writes what is different. Calls that wait use one run. It never fails, because the app can work without the shims. */
  update(): Promise<void> {
    if (!this.started) return Promise.resolve()
    this.next ??= this.last = this.last.then(async () => {
      this.next = null
      await this.write().catch((e: Error) => console.error(`shims: ${e.message}`))
    })
    return this.next
  }

  /** The app quits. Writes a change that waits, and then nothing more. */
  close(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
      void this.update()
    }
    this.started = false
    return this.last
  }

  private async write(): Promise<void> {
    const { data, settings, projects, builds, environments, companion } = this.o
    const { defaults, shims } = settings.get()
    // "Newest" is the newest one that is installed, because a shim downloads nothing.
    const php_line = defaults.php_line ?? builds.lines('php')[0] ?? null
    const node_line = defaults.node_line ?? newestNode(builds.lines('node'))
    await this.npmConfig()
    const scopes = projects.all().map(async (p) => {
      const environment = await environments.project(p)
      // The folder can be missing.
      const root = await realpath(p.root).catch(() => p.root)
      return { id: p.id, name: p.name, root, url: environment.env['WEBSTACK_URL']!, php: p.php !== null, environment }
    })
    const [outside, list] = await Promise.all([environments.defaults({ php_line, node_line }), Promise.all(scopes)])
    const index = shimIndex(outside, list, shims)
    // It has the variables of the projects, so only the user can read it.
    await writeChanged({ [data.shimIndex]: `${JSON.stringify(index)}\n` })
    await writeShims({ dir: data.shims, companion, names: shimNames(shims), platform: this.platform })
    if (this.platform === 'win32') await removePowerShellScripts(data.npm)
  }

  /**
   * `npm install -g` puts packages in one folder for all Node lines.
   * This file of npm has the lowest priority, so a folder that the user
   * selected in their own config stays.
   */
  private async npmConfig(): Promise<void> {
    const { builds, data } = this.o
    const files = builds.lines('node').flatMap((line) => {
      const node = builds.node(line)
      const npm = node && npmPackage(node.exe, this.platform)
      return npm && existsSync(npm) ? [[join(npm, 'npmrc'), `prefix = ${JSON.stringify(slashes(data.npm, this.platform))}\n`]] : []
    })
    await writeChanged(Object.fromEntries(files) as Record<string, string>)
  }
}
