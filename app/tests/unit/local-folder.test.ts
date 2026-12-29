import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openCore, type Core } from '../../src/main/core'
import { detect } from '../../src/main/projects/detect'
import { checkLocal, isNetworkPath, MAX_PATH } from '../../src/main/projects/local-folder'
import { DataFolder } from '../../src/main/storage/data-folder'

describe('network folders on Windows', () => {
  it.each(['\\\\server\\share\\shop', '\\\\wsl.localhost\\Debian\\srv\\shop', '\\\\wsl$\\Debian', '//server/share', '\\\\?\\UNC\\server\\share'])('finds %s', (path) => expect(isNetworkPath(path)).toBe(true))
  it.each(['C:\\sites\\shop', 'C:/sites', '\\\\?\\C:\\sites', '\\\\.\\C:\\sites', '/srv/shop', 'Z:\\'])('accepts %s', (path) => expect(isNetworkPath(path)).toBe(false))

  it('refuses a path that is too long for the programs of Windows', async () => {
    const path = `C:\\${'a'.repeat(MAX_PATH)}`
    await expect(checkLocal(path, 'win32')).rejects.toThrow('has 243 characters')
    await expect(checkLocal(path.slice(0, MAX_PATH), 'win32')).resolves.toBeUndefined()
    await expect(checkLocal(path, 'linux')).resolves.toBeUndefined()
  })

  it('refuses them only on Windows', async () => {
    await expect(checkLocal('\\\\server\\share', 'win32')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(checkLocal('//server/share', 'linux')).resolves.toBeUndefined()
    await expect(checkLocal('//server/share', 'darwin')).resolves.toBeUndefined()
    await expect(checkLocal(tmpdir(), 'win32')).resolves.toBeUndefined()
  })
})

// The share of a drive for administrators. Not each computer has it.
const share = (path: string): string => path.replace(/^([A-Z]):/i, '\\\\localhost\\$1$$')

describe.skipIf(process.platform !== 'win32')('a project in a network folder', () => {
  let dir: string
  let core: Core
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-net-')))
    core = await openCore(new DataFolder(join(dir, 'data')))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('is refused for a new project, a clone and the detection', async (t) => {
    const root = share(dir)
    if (!existsSync(root)) return t.skip()
    const message = /is a network folder/
    await expect(core.projects.create({ name: 'Shop', root, mode: 'static' })).rejects.toThrow(message)
    await expect(core.projects.create({ name: 'Shop', root: join(root, 'new'), create_folder: true, mode: 'static' })).rejects.toThrow(message)
    await expect(core.projects.checkNewRoot(join(root, 'clone'))).rejects.toThrow(message)
    await expect(detect(root, { php: [], node: [], pnpm: [], yarn: [], bun: [] })).rejects.toThrow(message)
    expect(core.projects.all()).toEqual([])
  })
})
