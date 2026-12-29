// The disk space that Webstack uses (APP-35).
import { readdir, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { DiskUse } from '@shared/storage'
import type { DataFolder } from './data-folder'

/** Bytes of all files in a folder. Null: the folder does not exist. */
export async function folderSize(dir: string): Promise<number | null> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => null)
  if (!entries) return null
  // A server can delete a file at any time. Two names of one file use the space only once.
  const sizes = await Promise.all(entries.filter((e) => e.isFile()).map((e) => stat(join(e.parentPath, e.name)).then((s) => s.size / Math.max(1, s.nlink), () => 0)))
  return Math.round(sizes.reduce((a, b) => a + b, 0))
}

/** Free bytes that the user can use on the disk of a folder. */
export async function freeSpace(path: string): Promise<number> {
  const s = await statfs(path)
  return s.bavail * s.bsize
}

/** Counts all files, so it can need some seconds. */
export async function diskUse(data: DataFolder): Promise<Pick<DiskUse, 'free' | 'sizes'>> {
  const size = async (...folders: string[]): Promise<number> => (await Promise.all(folders.map(folderSize))).reduce<number>((a, b) => a + (b ?? 0), 0)
  const [runtimes, services, packages, logs, downloads, other, free] = await Promise.all([
    size(data.builds),
    size(data.serviceData),
    size(data.npm),
    size(data.logs),
    size(data.downloads),
    // Not the size of the complete folder: on macOS, it is also the folder of the app window.
    size(...data.others),
    freeSpace(data.path).catch(() => null),
  ])
  return { free, sizes: { runtimes, services, packages, logs, downloads, other } }
}

/** Deletes what the downloads left. No download must run. */
export async function clearDownloads(data: DataFolder): Promise<void> {
  const names = await readdir(data.downloads).catch(() => [])
  await Promise.all(names.map((name) => rm(join(data.downloads, name), { recursive: true, force: true, maxRetries: 5 })))
}
