// Opens the settings files that earlier versions of the app made (DATA-2).
// scripts/save-data-folder.mjs makes the folders.
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Project } from '@shared/project'
import type { Instance } from '@shared/service'
import type { Settings } from '@shared/settings'
import { exactBuild, InstalledBuilds } from '../../src/main/catalog/installed'
import { openCore } from '../../src/main/core'
import { DataFolder } from '../../src/main/storage/data-folder'

const FOLDERS = join(import.meta.dirname, '../data-folders')

describe.each(await readdir(FOLDERS))('the data folder of version %s', (version) => {
  let dir: string
  /** The saved files of a folder, by ID. */
  const saved = async <T extends { id: string }>(folder: string): Promise<T[]> => {
    const names = (await readdir(join(FOLDERS, version, folder))).sort()
    return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(FOLDERS, version, folder, n), 'utf8')) as T))
  }
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1)
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ws-old-'))
    await cp(join(FOLDERS, version), dir, { recursive: true })
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('opens with all projects, databases and settings', async () => {
    const core = await openCore(new DataFolder(dir))
    expect([core.projects.problems(), core.instances.problems]).toEqual([[], []])

    // Fields whose form can change in a later version are not here.
    const projects = await saved<Project>('projects')
    expect(projects.length).toBeGreaterThan(0)
    const main = ({ id, name, root, mode, hostnames, services, env }: Project) => ({ id, name, root, mode, hostnames, services, env })
    expect(core.projects.all().map(main).sort(byId)).toEqual(projects.map(main).sort(byId))
    const instances = await saved<Instance>('instances')
    expect(instances.length).toBeGreaterThan(0)
    const service = ({ id, service, line, port, admin_password, kept }: Instance) => ({ id, service, line, port, admin_password, kept })
    expect(core.instances.all().map(service).sort(byId)).toEqual(instances.map(service).sort(byId))
    const settings = JSON.parse(await readFile(join(FOLDERS, version, 'settings.json'), 'utf8')) as Settings
    expect(core.settings.get()).toMatchObject({ general: { theme: settings.general.theme }, defaults: { tld: settings.defaults.tld } })

    // A change writes the files in the new form.
    for (const { id } of projects) await core.projects.update(id, { autostart: true })
    const again = await openCore(new DataFolder(dir))
    expect(again.projects.all().map((p) => p.autostart)).toEqual(projects.map(() => true))
  })

  it('has all its builds', async () => {
    const builds = new InstalledBuilds(join(dir, 'builds'))
    await builds.scan()
    const folders = (await readdir(join(FOLDERS, version, 'builds'), { recursive: true })).filter((f) => f.endsWith('build.json')).map((f) => dirname(f))
    expect(folders.length).toBeGreaterThan(0)
    expect(builds.all().map((b) => join(b.package, exactBuild(b))).sort()).toEqual(folders.sort())
  })
})
