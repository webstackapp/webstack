// Watches one folder of each project, without its subfolders. Nothing runs
// while the files do not change (NFR-1).
import { watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'

/** A program can change many files for one action. */
const SETTLE_MS = 300

interface Watched {
  dir: string
  /** A new folder can have the same path. */
  inode: number
  watcher: FSWatcher
}

export class FolderWatchers {
  private readonly all = new Map<string, Watched>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private active = true

  /** `files`: the names that matter. */
  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly files: RegExp,
    private readonly onChange: (id: string) => void,
  ) {}

  /**
   * On Windows, a folder cannot get a new name while a program watches a folder
   * in it. So the app watches there only while the user works with the app.
   */
  setActive(active: boolean): void {
    this.active = active || this.platform !== 'win32'
    if (!this.active) for (const id of [...this.all.keys()]) this.forget(id)
  }

  /** Does nothing if it watches this folder now, or if the folder does not exist. */
  async watch(id: string, dir: string): Promise<void> {
    const inode = await stat(dir).then((s) => s.ino, () => null)
    const now = this.all.get(id)
    if (now && now.dir === dir && now.inode === inode) return
    this.forget(id)
    if (inode === null || !this.active) return
    try {
      const watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (file === null || this.files.test(file)) this.later(id)
      })
      watcher.on('error', () => {
        if (this.all.get(id)?.watcher === watcher) this.forget(id)
      })
      this.all.set(id, { dir, inode, watcher })
    } catch {
      // The system permits no more watchers. The app also looks when its window gets the focus.
    }
  }

  ids(): string[] {
    return [...this.all.keys()]
  }

  forget(id: string): void {
    this.all.get(id)?.watcher.close()
    this.all.delete(id)
  }

  close(): void {
    for (const id of [...this.all.keys()]) this.forget(id)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private later(id: string): void {
    clearTimeout(this.timers.get(id))
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id)
      this.onChange(id)
    }, SETTLE_MS))
  }
}
