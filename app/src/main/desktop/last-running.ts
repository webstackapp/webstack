// The projects that ran before the last quit (PRJ-36).
//
// The list starts again with the app. After that, only a stop by the user removes
// a project. So a quit, a crash or a restart of the computer does not change it.
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { ProjectRunner } from '../runtime/runner'
import { writeJson } from '../storage/json-file'

const listSchema = z.array(z.string())

export class LastRunning {
  private last: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly file: string,
    private readonly ids: Set<string>,
  ) {}

  static async open(file: string): Promise<LastRunning> {
    // Without a good file, no project starts. The user can start each one.
    const ids = await readFile(file, 'utf8').then((s) => listSchema.parse(JSON.parse(s))).catch(() => [])
    return new LastRunning(file, new Set(ids))
  }

  list(): string[] {
    return [...this.ids]
  }

  follow(runner: Pick<ProjectRunner, 'on'>): void {
    runner.on('status', ({ id, state }) => {
      if ((state === 'running' || state === 'degraded') && !this.ids.has(id)) this.save(() => this.ids.add(id))
    })
    runner.on('stop', (id) => this.ids.has(id) && this.save(() => this.ids.delete(id)))
  }

  /** The app started: `ids` start now. The others of the earlier run do not run. */
  startsWith(ids: string[]): void {
    const old = this.list().filter((id) => !ids.includes(id))
    if (old.length) this.save(() => old.forEach((id) => this.ids.delete(id)))
  }

  /** One write after the other, each with the newest list. */
  private save(change: () => void): void {
    change()
    this.last = this.last.then(() => writeJson(this.file, this.list())).catch(() => undefined)
  }
}
