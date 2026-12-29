// JSON files with a `schema` number (DATA-2, DATA-3).
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { AppError } from '@shared/result'

/** Changes a file of schema N to schema N + 1. The key is N. */
export type Migrations = Record<number, (old: Record<string, unknown>) => Record<string, unknown>>

/**
 * Windows refuses the rename while another program has the old file open, for
 * example a virus scanner. This takes a short time, so try again.
 */
async function replace(from: string, to: string): Promise<void> {
  const end = Date.now() + 2000
  for (;;) {
    try {
      return await rename(from, to)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? ''
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || Date.now() > end) throw e
    }
    await sleep(20)
  }
}

/** Writes to a temporary file, flushes it, and renames it over the old file. */
export async function writeFileAtomic(path: string, content: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const f = await open(tmp, 'wx', mode)
    try {
      await f.writeFile(content)
      await f.sync()
    } finally {
      await f.close()
    }
    await replace(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
}

export function writeJson(path: string, value: unknown): Promise<void> {
  return writeFileAtomic(path, JSON.stringify(value, null, 2) + '\n')
}

export interface ReadOptions<T extends z.ZodType> {
  schema: T
  version: number
  migrations: Migrations
  /** Old files are copied here before a migration. */
  backups: string
}

/** Reads and checks a file. Returns null if it does not exist. */
export async function readJson<T extends z.ZodType>(path: string, opts: ReadOptions<T>): Promise<z.output<T> | null> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (e) {
    throw new AppError('INVALID', `${path}: ${(e as Error).message}`)
  }
  const from = (value as { schema?: unknown } | null)?.schema
  if (typeof from !== 'number' || !Number.isInteger(from)) throw new AppError('INVALID', `${path}: no schema number`)
  if (from > opts.version) {
    throw new AppError('NEWER_SCHEMA', `${path} comes from a newer version of Webstack (schema ${from}).`)
  }
  for (let v = from; v < opts.version; v++) {
    const step = opts.migrations[v]
    if (!step) throw new AppError('INVALID', `${path}: schema ${v} is not supported`)
    value = { ...step(value as Record<string, unknown>), schema: v + 1 }
  }
  const parsed = opts.schema.safeParse(value)
  if (!parsed.success) throw new AppError('INVALID', `${path}: ${z.prettifyError(parsed.error)}`)
  if (from < opts.version) {
    await mkdir(opts.backups, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    await copyFile(path, join(opts.backups, `${basename(path, '.json')}.schema${from}.${stamp}.json`))
    await writeJson(path, parsed.data)
  }
  return parsed.data
}
