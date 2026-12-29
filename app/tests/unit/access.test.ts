import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { protectDataFolder, testDisk } from '../../src/main/storage/access'

const run = promisify(execFile)

// The rights are tested in the companion. This is only how the app asks for them.
describe.skipIf(process.platform === 'win32')('protectDataFolder', () => {
  let dir: string
  beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'ws-access-'))))
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const companion = async (script: string) => {
    const path = join(dir, 'webstack')
    await writeFile(path, `#!/bin/sh\n${script}\n`)
    await chmod(path, 0o755)
    return path
  }

  it('makes the folder, and refuses the one of a different user', async () => {
    const data = join(dir, 'a/data')
    await protectDataFolder('', data, 'linux')
    expect((await stat(data)).mode & 0o777).toBe(0o700)
    await writeFile(join(dir, 'file'), '')
    await expect(protectDataFolder('', join(dir, 'file/data'), 'linux')).rejects.toThrow('cannot make the folder')
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    await expect(protectDataFolder('', data, 'linux')).rejects.toThrow('belongs to a different user')
    uid.mockRestore()
  })

  it('tests the disk, and leaves no files', async () => {
    await testDisk(dir)
    expect(await readdir(dir)).toEqual([])
    await expect(testDisk('/proc/self')).rejects.toThrow('cannot use the disk')
  })

  it.runIf(process.platform === 'darwin')('refuses an exFAT disk', { timeout: 60_000 }, async () => {
    const [image, disk] = [join(dir, 'disk.dmg'), join(dir, 'disk')]
    await run('hdiutil', ['create', '-size', '20m', '-fs', 'ExFAT', '-volname', 'WSTEST', image])
    await run('hdiutil', ['attach', '-nobrowse', '-mountpoint', disk, image])
    try {
      await mkdir(join(disk, 'data'))
      await expect(testDisk(join(disk, 'data'))).rejects.toThrow('cannot use the disk')
      expect(await readdir(join(disk, 'data'))).toEqual([])
    } finally {
      await run('hdiutil', ['detach', '-force', disk])
    }
  })

  it('runs the companion only on Windows, and gives its message to the user', async () => {
    const refuse = await companion('echo "$1 $2 is not safe" >&2; exit 1')
    await expect(protectDataFolder(refuse, '/d', 'win32')).rejects.toThrow(/^data-folder \/d is not safe$/)
    await protectDataFolder(refuse, join(dir, 'd'), 'linux')
    await protectDataFolder(await companion('exit 0'), '/d', 'win32')
    // The app then shows that the companion is missing.
    await protectDataFolder(join(dir, 'missing'), '/d', 'win32')
  })
})
