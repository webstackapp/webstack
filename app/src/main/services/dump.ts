// SQL files that the user imports (SVC-30). They can come from a different
// server, so some statements must not run: the ones that select a different
// database, and the ones that need an account of the old server.
import { createReadStream, createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { AppError } from '@shared/result'
import type { DatabaseService } from '@shared/service'

const NEWLINE = 0x0a

/** Gives each line to `line`, which returns the text to write, or null to leave the line out. */
class Lines extends Transform {
  private rest: Buffer[] = []

  constructor(private readonly line: (line: Buffer) => Buffer | null) {
    super()
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    let start = 0
    try {
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        this.out(chunk.subarray(start, end + 1))
        start = end + 1
      }
      if (start < chunk.length) this.rest.push(chunk.subarray(start))
      done()
    } catch (e) {
      done(e as Error)
    }
  }

  override _flush(done: TransformCallback): void {
    try {
      if (this.rest.length) this.out(Buffer.alloc(0))
      done()
    } catch (e) {
      done(e as Error)
    }
  }

  private out(end: Buffer): void {
    const text = this.line(this.rest.length ? Buffer.concat([...this.rest, end]) : end)
    this.rest = []
    if (text) this.push(text)
  }
}

/** Longer lines have data. */
const MAX_LINE = 2000

const NAME = '[`"]?([^`";\\s]+)[`"]?'
const MY_USE = new RegExp(`^\\s*USE\\s+${NAME}\\s*;?\\s*$`, 'i')
const MY_DATABASE = /^\s*(\/\*!\d+\s*)?(CREATE|DROP)\s+(DATABASE|SCHEMA)\b[^;]*;?\s*$/i
/** The account of the old server. Without this part, the account of the import owns the view or the procedure. */
const MY_DEFINER = /\bDEFINER\s*=\s*(`[^`]*`|'[^']*'|[\w%.-]+)@(`[^`]*`|'[^']*'|[\w%.-]+)/gi

/** Settings that only an administrator can change. The first one can have more than one line. */
const MY_SETTING = /^SET @@(GLOBAL\.GTID_PURGED|SESSION\.SQL_LOG_BIN)\b/i
/** The first line of a file from MariaDB. MySQL does not know it, and the import has the same protection. */
const MY_SANDBOX = /^\/\*M?!999999\\-/

function mysqlFilter(): (line: Buffer) => Buffer | null {
  let used: string | null = null
  let setting = false
  return (line) => {
    if (line.length > MAX_LINE) return line
    const text = line.toString('latin1')
    setting ||= MY_SETTING.test(text)
    if (setting) {
      setting = !/;\s*$/.test(text)
      return null
    }
    if (MY_SANDBOX.test(text)) return null
    const [, use] = MY_USE.exec(text) ?? []
    if (use) {
      if (used !== null && used !== use) throw new AppError('INVALID', `The file has more than one database: "${used}" and "${use}". Import a file with one database.`)
      used = use
      return null
    }
    if (MY_DATABASE.test(text)) return null
    // A row can have the same text.
    if (/^\s*(INSERT|REPLACE|\(|--)/i.test(text) || !/DEFINER/i.test(text)) return line
    return Buffer.from(text.replace(MY_DEFINER, ''), 'latin1')
  }
}

const PG_COPY = /^COPY .* FROM stdin;\s*$/i
const PG_SKIP = [
  /^ALTER .* OWNER TO [^;]+;\s*$/i,
  /^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES) .*;\s*$/i,
  /^(CREATE|DROP|ALTER) DATABASE .*;\s*$/i,
  /^CREATE SCHEMA public;\s*$/i,
  /^COMMENT ON (SCHEMA public|EXTENSION) .*;\s*$/i,
  // Only a new server knows it.
  /^SET transaction_timeout = .*;\s*$/i,
  /^\\(connect|c|restrict|unrestrict)\b/,
]

function postgresFilter(): (line: Buffer) => Buffer | null {
  let copy = false
  return (line) => {
    if (copy) {
      copy = !/^\\\.\s*$/.test(line.subarray(0, 8).toString('latin1'))
      return line
    }
    if (line.length > MAX_LINE) return line
    const text = line.toString('latin1')
    copy = PG_COPY.test(text)
    return PG_SKIP.some((r) => r.test(text)) ? null : line
  }
}

export interface ImportFile {
  /** `restore`: the file is in the own format of `pg_dump`. */
  kind: 'sql' | 'restore'
}

async function head(file: string): Promise<Buffer> {
  const f = await open(file, 'r').catch((e: Error) => {
    throw new AppError('NOT_FOUND', `The file "${file}" cannot be read: ${e.message}`)
  })
  try {
    const { buffer, bytesRead } = await f.read(Buffer.alloc(8), 0, 8, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await f.close()
  }
}

const isGzip = (start: Buffer): boolean => start[0] === 0x1f && start[1] === 0x8b

/**
 * Writes the statements that must run to `target`. `key`: a random word. With
 * it, psql refuses commands that start other programs or read files.
 */
export async function prepareImport(service: DatabaseService, source: string, target: string, key: string): Promise<ImportFile> {
  const start = await head(source)
  if (start.subarray(0, 5).toString('latin1') === 'PGDMP') {
    if (service !== 'postgresql') throw new AppError('INVALID', 'This file is a backup of PostgreSQL.')
    return { kind: 'restore' }
  }
  if (start.subarray(0, 2).toString('latin1') === 'PK') throw new AppError('INVALID', 'The file is a ZIP archive. Unpack it first.')
  const out = createWriteStream(target, { mode: 0o600 })
  const postgres = service === 'postgresql'
  if (postgres) out.write(`\\restrict ${key}\n`)
  const filter = new Lines(postgres ? postgresFilter() : mysqlFilter())
  const input = createReadStream(source)
  await (isGzip(start) ? pipeline(input, createGunzip(), filter, out) : pipeline(input, filter, out)).catch((e: Error) => {
    throw e instanceof AppError ? e : new AppError('INVALID', `The file cannot be read: ${e.message}`)
  })
  return { kind: 'sql' }
}

export const compress = (source: string, target: string): Promise<void> =>
  pipeline(createReadStream(source), createGzip(), createWriteStream(target, { mode: 0o600 }))
