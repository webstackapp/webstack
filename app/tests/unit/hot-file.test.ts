import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HotFiles } from '../../src/main/projects/hot-file'
import { ProjectRegistry } from '../../src/main/projects/registry'
import { DataFolder } from '../../src/main/storage/data-folder'
import { SettingsStore } from '../../src/main/storage/settings'

describe('the address of Vite in a Laravel project', () => {
  let dir: string
  let hot: string
  let projects: ProjectRegistry
  let files: HotFiles

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-hot-')))
    hot = join(dir, 'site/public/hot')
    await mkdir(join(dir, 'site/public'), { recursive: true })
    const data = new DataFolder(join(dir, 'data'))
    await mkdir(data.path)
    projects = await ProjectRegistry.open(data, await SettingsStore.open(data))
    await projects.create({ name: 'Site', root: join(dir, 'site'), mode: 'php', php_line: '8.5', web: { document_root: 'public', url_handling: 'front-controller' } })
    files = new HotFiles({ projects, platform: 'darwin' })
  })
  afterEach(async () => {
    files.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  it('tells the user about an http address, until the user closes the message', async () => {
    const told: string[][] = []
    files.on('change', (list) => told.push(list))
    await files.refresh()
    expect(files.list()).toEqual([])
    // The app sees the file by itself. macOS can lose a change just after the start of a watch.
    await vi.waitFor(async () => {
      if (files.list().length === 0) await writeFile(hot, 'http://[::1]:21555')
      expect(files.list()).toEqual(['site'])
    }, { timeout: 4500, interval: 500 })
    await writeFile(hot, 'https://vite.site.test')
    await files.refresh('site')
    expect(files.list()).toEqual([])
    await writeFile(hot, 'http://127.0.0.1:21555')
    await files.refresh()
    files.dismiss('site')
    expect(told).toEqual([['site'], [], ['site'], []])
    await rm(hot)
    await files.refresh()
    await writeFile(hot, 'http://127.0.0.1:21555')
    await files.refresh()
    expect(files.list()).toEqual([])
  })

  it('does not look at a project without HTTPS, or on a system without Safari', async () => {
    await writeFile(hot, 'http://127.0.0.1:21555')
    const linux = new HotFiles({ projects, platform: 'linux' })
    await linux.refresh()
    expect(linux.list()).toEqual([])
    await files.refresh()
    expect(files.list()).toEqual(['site'])
    await projects.update('site', { https: 'off' })
    await files.refresh()
    expect(files.list()).toEqual([])
  })
})
