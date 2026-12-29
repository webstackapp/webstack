// The log of the app itself, `<data>/logs/app/app.log` (LOG-1).
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { LogLevel } from '@shared/log'
import type { DataFolder } from '../storage/data-folder'

export class AppLog {
  readonly file: string

  constructor(
    data: DataFolder,
    private readonly maxBytes = 5 * 1024 * 1024,
  ) {
    this.file = join(data.logs, 'app', 'app.log')
  }

  /** The app writes few lines, so it can wait for the disk. */
  write(level: LogLevel, message: string): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      // One old file is enough here (LOG-4).
      if ((statSync(this.file, { throwIfNoEntry: false })?.size ?? 0) >= this.maxBytes) renameSync(this.file, `${this.file}.1`)
      appendFileSync(this.file, `${new Date().toISOString()} [${level}] ${message}\n`, { mode: 0o600 })
    } catch {
      // A full disk must not stop the app.
    }
  }
}
