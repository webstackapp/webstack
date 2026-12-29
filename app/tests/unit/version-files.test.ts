import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { VersionChange } from '@shared/detect'
import { detect, type Available } from '../../src/main/projects/detect'
import { ProjectRegistry } from '../../src/main/projects/registry'
import { VersionFiles } from '../../src/main/projects/version-files'
import { DataFolder } from '../../src/main/storage/data-folder'
import { SettingsStore } from '../../src/main/storage/settings'

const available: Available = { php: ['8.3', '8.4', '8.5'], node: ['22', '24', '26'], pnpm: ['10', '11'], yarn: ['4'], bun: ['1'] }

describe('the version files of a project (CLI-19)', () => {
  let dir: string
  let root: string
  let data: DataFolder
  let projects: ProjectRegistry
  let files: VersionFiles
  const open = (): VersionFiles =>
    new VersionFiles({ data, projects, platform: process.platform, detect: ({ root: r, php, node }) => detect(r, available, { php: php?.line, node: node?.line }) })
  const write = (name: string, text: string): Promise<void> => writeFile(join(root, name), text)
  const short = (list = files.list()): string[] => list.map(({ field, file, wanted, now, found }) => `${field} ${file} ${wanted}: ${now} > ${found}`)
  /** The app sees the change by itself. */
  const changed = (): Promise<VersionChange[]> => new Promise((resolve) => files.once('change', resolve))

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-versions-')))
    root = join(dir, 'site')
    await mkdir(root)
    data = new DataFolder(join(dir, 'data'))
    await mkdir(data.path)
    projects = await ProjectRegistry.open(data, await SettingsStore.open(data))
    await write('.nvmrc', '24\n')
    await write('composer.json', '{ "require": { "php": "^8.3" } }')
    await write('package.json', '{ "packageManager": "pnpm@10.1.0" }')
    // The user selected a different Node than the file.
    await projects.create({ name: 'Site', root, mode: 'php', php_line: '8.3', node: { line: '22', pm: 'pnpm', pm_line: '10' } })
    files = open()
    await files.refresh()
  })
  afterEach(async () => {
    files.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  it('shows a new value until the user applies it', async () => {
    expect(files.list()).toEqual([])
    let next = changed()
    await write('.nvmrc', '26\n')
    expect(short(await next)).toEqual(['node .nvmrc 26: 22 > 26'])
    next = changed()
    await projects.update('site', files.list()[0]!.patch)
    expect(await next).toEqual([])
    expect(projects.get('site').node).toMatchObject({ line: '26', pm: 'pnpm' })
    // The user agreed with this value, so a different choice is not a problem.
    await projects.update('site', { node: { line: '22' } as never })
    await files.refresh()
    expect(files.list()).toEqual([])
  })

  it('stays away after "Ignore", until the file changes again', async () => {
    await write('composer.json', '{ "require": { "php": "^8.4" } }')
    await write('package.json', '{ "packageManager": "pnpm@11.0.0" }')
    await files.refresh()
    expect(short()).toEqual(['php composer.json ^8.4: 8.3 > 8.5', 'package_manager package.json pnpm 11: pnpm 10 > pnpm 11'])
    await files.ignore('site', 'php')
    expect(short()).toEqual(['package_manager package.json pnpm 11: pnpm 10 > pnpm 11'])
    // Also after a new start of the app.
    files.close()
    files = open()
    await files.refresh()
    expect(short()).toHaveLength(1)
    await write('composer.json', '{ "require": { "php": "~8.4.0" } }')
    await files.refresh()
    expect(short()[0]).toBe('php composer.json ~8.4.0: 8.3 > 8.4')
    expect(projects.get('site').php!.line).toBe('8.3')
  })

  it('sees a change that occurred while the app was closed, and a value that comes back', async () => {
    files.close()
    await write('.php-version', '8.4')
    files = open()
    await files.refresh()
    expect(short()).toEqual(['php .php-version 8.4: 8.3 > 8.4'])
    await rm(join(root, '.php-version'))
    await files.refresh()
    expect(files.list()).toEqual([])
    // A lockfile is not a version file, and a file that is not complete changes nothing.
    await write('package.json', '{ "pack')
    await write('yarn.lock', '')
    await files.refresh()
    expect(files.list()).toEqual([])
    expect(JSON.parse(await readFile(join(data.projectRun('site'), 'version-files.json'), 'utf8'))).toMatchObject({ package_manager: 'package.json: pnpm 10' })
  })

  it('sees the first version file of a project', async () => {
    await mkdir(join(dir, 'empty'))
    await projects.create({ name: 'Empty', root: join(dir, 'empty'), mode: 'php', php_line: '8.3' })
    await files.refresh()
    expect(files.list()).toEqual([])
    const next = changed()
    await writeFile(join(dir, 'empty', '.php-version'), '8.4\n')
    expect(short(await next)).toEqual(['php .php-version 8.4: 8.3 > 8.4'])
  })

  it('watches a new folder with the same path', async () => {
    await rename(root, join(dir, 'old'))
    await files.refresh()
    await mkdir(root)
    await write('.nvmrc', '24\n')
    await files.refresh()
    const next = changed()
    await write('.nvmrc', '26\n')
    expect(short(await next)).toEqual(['node .nvmrc 26: 22 > 26'])
  })
})
