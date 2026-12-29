// The files that name the versions of a project (CLI-19). When one of them
// changes, the project screen shows the new value. The app never changes a
// version by itself.
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Detection, VersionChange } from '@shared/detect'
import type { Project } from '@shared/project'
import type { DataFolder } from '../storage/data-folder'
import { writeJson } from '../storage/json-file'
import { differences } from './detect'
import type { ProjectRegistry } from './registry'
import { FolderWatchers } from './watch'

const FILES = /^(\.nvmrc|\.node-version|\.tool-versions|\.php-version|composer\.json|package\.json)$/

type Field = VersionChange['field']
/** What each file said when the user last agreed with it, or ignored it. */
const seenSchema = z.partialRecord(z.enum(['php', 'node', 'package_manager']), z.string())
type Seen = z.infer<typeof seenSchema>

export interface VersionFilesOptions {
  data: DataFolder
  projects: ProjectRegistry
  platform: NodeJS.Platform
  detect: (project: Project) => Promise<Detection>
}

export class VersionFiles extends EventEmitter<{ change: [VersionChange[]] }> {
  private readonly changes = new Map<string, VersionChange[]>()
  private readonly watchers: FolderWatchers
  /** One check after the other, so two of them do not write the same file. */
  private queue: Promise<unknown> = Promise.resolve()
  private last = '[]'

  constructor(private readonly o: VersionFilesOptions) {
    super()
    this.watchers = new FolderWatchers(o.platform, FILES, (id) => void this.refresh(id))
    // A new project, a different folder, or a different version.
    o.projects.on('change', () => void this.refresh())
  }

  list(): VersionChange[] {
    return [...this.changes.values()].flat()
  }

  /** Looks at one project or at all of them. */
  refresh(only?: string): Promise<void> {
    return this.next(async () => {
      const projects = this.o.projects.all()
      const ids = new Set(projects.map((p) => p.id))
      for (const id of this.changes.keys()) {
        if (ids.has(id)) continue
        this.changes.delete(id)
        this.watchers.forget(id)
      }
      for (const p of projects) if (only === undefined || p.id === only) await this.check(p)
    })
  }

  /** Until the file changes again. */
  ignore(id: string, field: Field): Promise<void> {
    return this.next(async () => {
      const change = this.changes.get(id)?.find((c) => c.field === field)
      if (!change) return
      await this.save(id, { ...(await this.seen(id)), [field]: signature(change) })
      await this.check(this.o.projects.get(id))
    })
  }

  setActive(active: boolean): void {
    this.watchers.setActive(active)
    if (active) void this.refresh()
  }

  close(): void {
    this.watchers.close()
  }

  private async check(project: Project): Promise<void> {
    const { id, root } = project
    await this.watchers.watch(id, root)
    // The folder can be missing. Then there is nothing new.
    const detection = await this.o.detect(project).catch(() => null)
    if (!detection) return
    const found = versions(detection)
    const wrong = differences(project, detection, null)
    const seen = await this.seen(id)
    const next: Seen = { ...seen }
    // At the first look, the user knows the files. After that, a new file is a change too.
    const first = seen === null
    const changes: VersionChange[] = []
    for (const v of found) {
      const now = signature(v)
      const difference = wrong.find((d) => d.field === v.field)
      const used = v.field === 'php' ? project.php : project.node
      if (used && difference && !first && seen[v.field] !== now) {
        changes.push({ ...v, project: id, now: difference.now, found: difference.found, patch: difference.patch })
      } else next[v.field] = now
    }
    this.changes.set(id, changes)
    if (JSON.stringify(next) !== JSON.stringify(seen)) await this.save(id, next)
  }

  private file(id: string): string {
    return join(this.o.data.projectRun(id), 'version-files.json')
  }

  /** Null: the app did not look at this project before. */
  private async seen(id: string): Promise<Seen | null> {
    try {
      return seenSchema.parse(JSON.parse(await readFile(this.file(id), 'utf8')))
    } catch {
      return null
    }
  }

  private async save(id: string, seen: Seen): Promise<void> {
    await writeJson(this.file(id), seen).catch((e: Error) => console.error(e.message))
  }

  private next(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work).catch((e: Error) => console.error(e.message)).then(() => {
      const text = JSON.stringify(this.list())
      if (text === this.last) return
      this.last = text
      this.emit('change', this.list())
    })
    this.queue = run
    return run
  }
}

type Version = Pick<VersionChange, 'field' | 'file' | 'wanted'>
const signature = ({ file, wanted }: Pick<Version, 'file' | 'wanted'>): string => `${file}: ${wanted}`

function versions({ php, node, package_manager: pm }: Detection): Version[] {
  return [
    ...(php ? [{ field: 'php' as const, file: php.file, wanted: php.wanted }] : []),
    ...(node ? [{ field: 'node' as const, file: node.file, wanted: node.wanted }] : []),
    // A lockfile is not a version file.
    ...(pm?.file === 'package.json' ? [{ field: 'package_manager' as const, file: pm.file, wanted: [pm.value.pm, pm.value.line].filter(Boolean).join(' ') }] : []),
  ]
}
