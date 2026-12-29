// Reads the log files for the log viewer (LOG-1). The programs and the
// companion write the files. The viewer asks again and again with its cursor,
// so the core keeps no state for it.
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { LogChunk, LogCursor } from '@shared/log'
import { AppError } from '@shared/result'
import { INSTANCE_ID } from '@shared/service'
import type { ProjectRegistry } from '../projects/registry'
import type { DataFolder } from '../storage/data-folder'

/** Read from the end of a file at the start, or when the viewer is too far behind. */
const TAIL = 256 * 1024
const MAX_BEHIND = 1024 * 1024

const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/
/** Folders in `<data>/logs` that belong to no project. */
const GLOBAL = ['router', 'app']
/** Folder with one folder for each service instance. */
const INSTANCES = 'instances'

export class LogReader {
  constructor(
    private readonly data: DataFolder,
    private readonly projects: ProjectRegistry,
  ) {}

  /** The log files of a project, or the global ones (`null`). */
  async sources(project: string | null): Promise<string[]> {
    if (project !== null) return logFiles(this.folder(project))
    const instances = (await names(join(this.data.logs, INSTANCES))).filter((id) => INSTANCE_ID.test(id)).sort()
    const dirs = [...GLOBAL, ...instances.map((id) => `${INSTANCES}/${id}`)]
    const lists = await Promise.all(dirs.map(async (dir) => (await logFiles(join(this.data.logs, dir))).map((f) => `${dir}/${f}`)))
    return lists.flat()
  }

  /** The full path of a source. Refuses all that `sources` cannot return. */
  path(project: string | null, source: string): string {
    const dirs = source.split('/')
    const file = dirs.pop()!
    const [dir = '', id] = dirs
    const known = project !== null ? !dirs.length : dirs.length === 1 ? GLOBAL.includes(dir) : dirs.length === 2 && dir === INSTANCES && INSTANCE_ID.test(id!)
    if (!known || !FILE.test(file)) throw new AppError('NOT_FOUND', `There is no log "${source}".`)
    return project === null ? join(this.data.logs, ...dirs, file) : join(this.folder(project), file)
  }

  /** The lines after the cursor. With no cursor, the last lines. */
  async read(project: string | null, source: string, cursor: LogCursor | null): Promise<LogChunk> {
    const path = this.path(project, source)
    const f = await openLog(path)
    // Between the two steps of a rotation, the file does not exist.
    if (!f) return { text: '', cursor, modified: null, skipped: false }
    try {
      const { file, size, modified } = await identify(f)
      if (!cursor) return { ...(await readFrom(f, file, size, 0, TAIL)), modified }
      if (cursor.file === file) return { ...(await readFrom(f, file, size, cursor.offset > size ? 0 : cursor.offset, MAX_BEHIND)), modified }
      const rest = await this.rest(`${path}.1`, cursor)
      const now = await readFrom(f, file, size, 0, MAX_BEHIND)
      return { ...now, modified, text: rest.text + now.text, skipped: rest.skipped || now.skipped }
    } finally {
      await f.close()
    }
  }

  /** The lines that came between the last read and the rotation. */
  private async rest(path: string, cursor: LogCursor): Promise<Pick<LogChunk, 'text' | 'skipped'>> {
    const f = await openLog(path)
    if (!f) return { text: '', skipped: true }
    try {
      const { file, size } = await identify(f)
      if (file !== cursor.file) return { text: '', skipped: true }
      return await readFrom(f, file, size, cursor.offset, MAX_BEHIND)
    } finally {
      await f.close()
    }
  }

  private folder(project: string): string {
    return this.data.projectLogs(this.projects.get(project).id)
  }
}

async function names(dir: string): Promise<string[]> {
  return readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return []
    throw e
  })
}

const logFiles = async (dir: string): Promise<string[]> => (await names(dir)).filter((n) => FILE.test(n)).sort()

async function openLog(path: string): Promise<FileHandle | null> {
  try {
    return await open(path, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

async function identify(f: FileHandle): Promise<{ file: string; size: number; modified: number }> {
  // File numbers on Windows are larger than a JavaScript number can hold.
  const s = await f.stat({ bigint: true })
  return { file: String(s.ino), size: Number(s.size), modified: Number(s.mtimeMs) }
}

/** Reads full lines from `from` to the end, and at most the last `max` bytes. */
async function readFrom(f: FileHandle, file: string, size: number, from: number, max: number): Promise<Omit<LogChunk, 'modified'>> {
  const start = Math.max(from, size - max)
  const skipped = start > from
  const buf = Buffer.alloc(size - start)
  const { bytesRead } = await f.read(buf, 0, buf.length, start)
  // A line that is not complete stays for the next read.
  const end = buf.lastIndexOf(0x0a, bytesRead - 1) + 1
  if (bytesRead === 0 || end === 0) return { text: '', cursor: { file, offset: start }, skipped }
  // The first line is cut when the start is in the middle of the file.
  const first = skipped ? buf.indexOf(0x0a) + 1 : 0
  return { text: buf.toString('utf8', first, end), cursor: { file, offset: start + end }, skipped }
}
