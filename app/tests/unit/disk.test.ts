import { link, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { settingsSchema } from '@shared/settings'
import { logLimits } from '../../src/main/logs/limits'
import { DataFolder } from '../../src/main/storage/data-folder'
import { clearDownloads, diskUse, folderSize } from '../../src/main/storage/disk'

let dir: string
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'ws-disk-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

const write = async (path: string, size: number): Promise<void> => {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), Buffer.alloc(size))
}

it('counts each category (APP-35)', async () => {
  await write('builds/php/8.3.1-1/bin/php', 1000)
  await write('data/mysql-shared/ibdata1', 200)
  await write('logs/app/app.log', 30)
  await write('downloads/abc.part', 4)
  await write('config/projects/shop/nginx.conf', 5)
  await write('ca/root.pem', 6)
  // Not from Webstack.
  await write('shop/index.php', 7)
  const { sizes, free } = await diskUse(new DataFolder(dir))
  expect(sizes).toEqual({ runtimes: 1000, services: 200, packages: 0, logs: 30, downloads: 4, other: 11 })
  expect(free).toBeGreaterThan(0)
})

it('counts a file with two names one time', async () => {
  await write('shims/webstack', 100)
  await link(join(dir, 'shims/webstack'), join(dir, 'shims/php'))
  expect(await folderSize(join(dir, 'shims'))).toBe(100)
  expect(await folderSize(join(dir, 'none'))).toBeNull()
})

it('clears only the download cache', async () => {
  const data = new DataFolder(dir)
  await clearDownloads(data)
  await write('downloads/abc.part', 4)
  await write('downloads/sysdep-vc/setup.exe', 4)
  await write('builds/x', 1)
  await clearDownloads(data)
  expect(await readdir(data.downloads)).toEqual([])
  expect(await readdir(data.builds)).toEqual(['x'])
})

it('limits the size of a log (LOG-4)', () => {
  const settings = (max_mb?: number) => settingsSchema.parse({ schema: 1, logs: { max_mb } })
  expect(logLimits(settings())).toEqual({ max_bytes: 10 * 1024 * 1024, keep: 3 })
  expect(logLimits(settings(1)).max_bytes).toBe(1024 * 1024)
  expect(() => settings(0)).toThrow()
})
