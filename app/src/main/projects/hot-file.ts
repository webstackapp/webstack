// The Vite plugin of Laravel writes the address of its server in the file `hot`
// of the document root, and deletes the file at its end. Safari does not load
// `http` files on an `https` page, so the project screen tells the user what to do.
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectRegistry } from './registry'
import { FolderWatchers } from './watch'

export interface HotFilesOptions {
  projects: ProjectRegistry
  platform: NodeJS.Platform
}

/** The IDs of the projects whose Vite has an `http` address on an `https` page. */
export class HotFiles extends EventEmitter<{ change: [string[]] }> {
  private readonly found = new Set<string>()
  /** Until the end of the app, because Vite writes the file at each start. */
  private readonly closed = new Set<string>()
  private readonly watchers: FolderWatchers
  private last = ''

  constructor(private readonly o: HotFilesOptions) {
    super()
    this.watchers = new FolderWatchers(o.platform, /^hot$/, (id) => void this.refresh(id))
    o.projects.on('change', () => void this.refresh())
  }

  list(): string[] {
    return [...this.found].filter((id) => !this.closed.has(id)).sort()
  }

  /** Looks at one project or at all of them. Only macOS has Safari. */
  async refresh(only?: string): Promise<void> {
    if (this.o.platform !== 'darwin') return
    const projects = this.o.projects.all().filter((p) => p.mode === 'php' && p.https !== 'off')
    const ids = new Set(projects.map((p) => p.id))
    for (const id of this.watchers.ids()) if (!ids.has(id)) this.watchers.forget(id)
    for (const id of this.found) if (!ids.has(id)) this.found.delete(id)
    for (const { id, root, web } of projects) {
      if (only !== undefined && id !== only) continue
      const dir = join(root, web.document_root)
      await this.watchers.watch(id, dir)
      const address = await readFile(join(dir, 'hot'), 'utf8').catch(() => '')
      if (address.trim().startsWith('http://')) this.found.add(id)
      else this.found.delete(id)
    }
    this.changed()
  }

  /** The user read it. */
  dismiss(id: string): void {
    this.closed.add(id)
    this.changed()
  }

  setActive(active: boolean): void {
    this.watchers.setActive(active)
    if (active) void this.refresh()
  }

  close(): void {
    this.watchers.close()
  }

  private changed(): void {
    const now = this.list().join()
    if (now === this.last) return
    this.last = now
    this.emit('change', this.list())
  }
}
