// `mail()` of PHP sends nothing in a project without Mailpit. PHP
// starts the companion as its mail program. It refuses the mail and writes a
// file with the ID of the project, which shows the app what to tell the user.
import { mkdir, readdir, rm } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { watchFolders } from './user-files'

export interface MailBlock {
  /** The companion. */
  exe: string
  /** The companion makes this file when it refuses a mail. */
  mark: string
}

export class BlockedMail extends EventEmitter<{ change: [project: string] }> {
  private readonly ids = new Set<string>()
  private readonly dir: string
  private stop: (() => void) | undefined

  constructor(run: string, private readonly exe: string) {
    super()
    this.dir = join(run, 'blocked-mail')
  }

  /** Starts without the files of the last run. */
  async listen(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true })
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    this.stop = watchFolders([this.dir], () => void this.read())
  }

  close(): void {
    this.stop?.()
  }

  target(project: string): MailBlock {
    return { exe: this.exe, mark: join(this.dir, project) }
  }

  has(project: string): boolean {
    return this.ids.has(project)
  }

  /** The user knows it, or the project has Mailpit now. */
  async clear(project: string): Promise<void> {
    if (!this.ids.delete(project)) return
    await rm(join(this.dir, project), { force: true })
    this.emit('change', project)
  }

  private async read(): Promise<void> {
    for (const project of await readdir(this.dir).catch(() => [])) {
      if (this.ids.has(project)) continue
      this.ids.add(project)
      this.emit('change', project)
    }
  }
}
