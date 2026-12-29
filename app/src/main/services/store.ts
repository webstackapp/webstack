// The service instances: one file per instance (architecture.md 3.2).
import { randomInt } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/result'
import { INSTANCE_ID, INSTANCE_SCHEMA, instanceSchema, type Instance, type ServicesView } from '@shared/service'
import type { DataFolder } from '../storage/data-folder'
import { readJson, writeJson } from '../storage/json-file'

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'

/** Letters and digits only, so it needs no quotes in a URL, a config file or a shell. */
export const newPassword = (): string => Array.from({ length: 24 }, () => LETTERS[randomInt(LETTERS.length)]).join('')

export class InstanceStore {
  private readonly map = new Map<string, Instance>()
  readonly problems: ServicesView['problems'] = []

  private constructor(private readonly data: DataFolder) {}

  static async open(data: DataFolder): Promise<InstanceStore> {
    const store = new InstanceStore(data)
    const names = await readdir(data.instances).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    })
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const file = join(data.instances, name)
      // One bad file must not hide the other instances.
      try {
        const i = await readJson(file, { schema: instanceSchema, version: INSTANCE_SCHEMA, migrations: {}, backups: data.backups })
        if (i && `${i.id}.json` !== name) throw new AppError('INVALID', `${file}: the ID "${i.id}" is not the file name`)
        if (i) store.map.set(i.id, i)
      } catch (e) {
        store.problems.push({ file, reason: (e as Error).message })
      }
    }
    return store
  }

  all(): Instance[] {
    return [...this.map.values()]
  }

  find(id: string): Instance | null {
    return this.map.get(id) ?? null
  }

  get(id: string): Instance {
    const i = this.map.get(id)
    if (!i) throw new AppError('NOT_FOUND', `There is no service "${id}".`)
    return i
  }

  /** IDs of files that the app cannot read are used too, so a new instance cannot get their data. */
  has(id: string): boolean {
    return this.map.has(id) || this.problems.some((p) => p.file === this.data.instance(id))
  }

  async save(instance: Instance): Promise<Instance> {
    const r = instanceSchema.safeParse(instance)
    if (!r.success) throw new AppError('INVALID', z.prettifyError(r.error))
    await writeJson(this.data.instance(r.data.id), r.data)
    this.map.set(r.data.id, r.data)
    return r.data
  }

  /** Deletes the instance with all its data. The caller stops it first. */
  async remove(id: string): Promise<void> {
    if (!INSTANCE_ID.test(id)) throw new AppError('INVALID', `"${id}" is not the ID of a service.`)
    const { data } = this
    // The data goes first. If that fails, the instance is still in the list.
    for (const dir of [data.instanceData(id), data.instanceRun(id), data.instanceConfig(id), data.instanceLogs(id)]) {
      // On Windows, a program that has ended can keep a file open for a moment.
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
    await rm(data.instance(id), { force: true })
    this.map.delete(id)
  }
}
