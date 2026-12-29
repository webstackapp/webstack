import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsSchema } from '@shared/settings'
import { openDataFolder, type Answer } from '../../src/main/desktop/data-folder-question'
import { DataFolder } from '../../src/main/storage/data-folder'
import { DataFolderChoice, isUnused, type ChoiceOptions } from '../../src/main/storage/data-folder-choice'
import { FirstFolder } from '../../src/main/storage/first-folder'
import { SettingsStore } from '../../src/main/storage/settings'
import { COMPANION } from '../helpers/programs'

vi.mock('electron', () => ({ app: {}, dialog: {} }))

const windows = process.platform === 'win32'
const NAME = windows ? 'Webstack' : process.platform === 'darwin' ? 'Webstack' : 'webstack'
let dir: string
let usual: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws d-')))
  usual = join(dir, 'usual', NAME)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true, maxRetries: 10 })
})

/** A choice whose usual folder is in the folder of the test. */
function choice(more: Partial<ChoiceOptions> = {}): DataFolderChoice {
  const c = new DataFolderChoice({ env: {}, platform: process.platform, home: dir, profile: join(dir, 'profile'), companion: COMPANION ?? 'missing', app: null, user: 'dev', ...more })
  Object.assign(c, { usual })
  return c
}
const file = (...path: string[]): string => join(dir, ...path)
const write = async (path: string, text = ''): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, text)
}
const saved = async (): Promise<unknown> => JSON.parse(await readFile(file('profile/data-folder.json'), 'utf8'))

describe('DataFolderChoice (DATA-4)', () => {
  it('uses the folder of the user at the next start', async () => {
    expect((await choice().open()).path).toBe(usual)
    const { path, existing } = await choice().check(file('my data'), usual)
    expect([path, existing]).toEqual([file('my data'), false])
    await choice().use(path)
    expect(await saved()).toEqual({ schema: 1, path })
    expect((await choice().open()).path).toBe(path)
    expect(await readdir(path)).toEqual(['settings.json'])
    expect((await choice({ env: { WEBSTACK_DATA: file('env') } }).open()).path).toBe(file('env'))
    await choice().use(usual)
    expect(existsSync(file('profile/data-folder.json'))).toBe(false)
    expect((await choice().open()).path).toBe(usual)
  })

  it('makes no empty folder in place of a missing one, or if the file is damaged', async () => {
    await choice().use(file('disk/data'))
    await rm(file('disk'), { recursive: true })
    await expect(choice().open()).rejects.toMatchObject({ code: 'FOLDER_MISSING' })
    expect(existsSync(file('disk'))).toBe(false)
    expect(await choice().suggestion()).toEqual({ path: usual, usual: true })
    for (const text of ['{', '{"schema":1,"path":"a"}', '{"schema":2,"path":"/a"}']) {
      await writeFile(file('profile/data-folder.json'), text)
      await expect(choice().open()).rejects.toThrow('is damaged')
    }
    expect(await choice().suggestion()).toEqual({ path: usual, usual: true })
  })

  it('does not use a folder with other files', async () => {
    await write(file('docs/a.txt'))
    expect(await choice().check(file('docs'), null)).toEqual({ path: file('docs', NAME), existing: false })
    // The settings of a different program.
    await write(file('docs', NAME, 'settings.json'), '{"editor.fontSize":14}')
    await expect(choice().check(file('docs'), null)).rejects.toThrow('not from Webstack')
    await expect(choice().check(file('docs/a.txt'), null)).rejects.toThrow('is not a folder')
    await write(file('new/.DS_Store'))
    expect((await choice().check(file('new'), null)).path).toBe(file('new'))
  })

  it('uses the data of an earlier installation, but not of a newer version', async () => {
    await write(file('old/settings.json'), '{"schema":1,"general":{"setup_done":true}}')
    await write(file('old/projects/shop.json'))
    expect(await choice().check(file('old'), usual)).toEqual({ path: file('old'), existing: true })
    await choice().use(file('old'))
    expect(await readFile(file('old/settings.json'), 'utf8')).toContain('setup_done')
    await write(file('newer/settings.json'), '{"schema":99}')
    await expect(choice().check(file('newer'), null)).rejects.toMatchObject({ code: 'NEWER_SCHEMA' })
  })

  it('refuses a folder in the current one or in the app, and a path that the programs cannot use', async () => {
    await mkdir(usual, { recursive: true })
    await expect(choice().check(usual, usual)).rejects.toThrow('already uses')
    await expect(choice().check(join(usual, 'data'), usual)).rejects.toThrow('uses now')
    // Its name starts with the same text.
    await choice().check(`${usual}-2`, usual)
    await expect(choice({ app: file('app') }).check(file('app/data'), null)).rejects.toThrow('folder of the app')
    await expect(choice().check(file('x'.repeat(100)), null)).rejects.toThrow('too long')
    if (windows) return expect(choice().check(file('caf\u00e9'), null)).rejects.toThrow('PHP on Windows')
    await expect(choice().check(file('a:b'), null)).rejects.toThrow('the character ":"')
    await symlink(usual, file('link'))
    await expect(choice().check(file('link'), usual)).rejects.toThrow('already uses')
  })

  it('suggests a folder for a second user of a Windows computer', async () => {
    const c = choice({ platform: 'win32' })
    expect(await c.suggestion()).toEqual({ path: `${usual}-dev`, usual: false })
    await write(`${usual}-dev/a.txt`)
    expect(await c.suggestion()).toMatchObject({ path: `${usual}-2` })
    expect(await choice({ platform: 'win32', user: 'J\u00f6rg' }).suggestion()).toMatchObject({ path: `${usual}-2` })
    expect(await choice({ platform: 'linux' }).suggestion()).toBeNull()
  })
})

describe('openDataFolder', () => {
  const answers = (list: Answer[], folders: (string | null)[] = []) => {
    const ask = vi.fn(() => Promise.resolve(list.shift() ?? 'quit'))
    return { ask, select: () => Promise.resolve(folders.shift() ?? null) }
  }

  it('asks for a different folder until one works', async () => {
    // A file in place of the folder: the app cannot make it.
    await write(usual)
    await write(file('docs', NAME, 'a.txt'))
    await write(file('docs/a.txt'))
    const q = answers(['retry', 'select', 'select', 'select'], [null, file('docs'), file('mine')])
    const data = await openDataFolder(choice(), q, 0)
    expect(data?.path).toBe(file('mine'))
    expect(q.ask).toHaveBeenCalledTimes(4)
    const [list, suggestion] = windows ? [['suggestion', 'select', 'retry', 'quit'], { path: `${usual}-dev`, usual: false }] : [['retry', 'select', 'quit'], null]
    expect(q.ask).toHaveBeenLastCalledWith(expect.stringContaining('not from Webstack'), list, suggestion)
    expect(await readFile(usual, 'utf8')).toBe('')
  })

  it('can go back to the usual folder, or quit', async () => {
    await choice().use(file('disk'))
    await rm(file('disk'), { recursive: true })
    const q = answers(['quit'])
    expect(await openDataFolder(choice(), q, 0)).toBeNull()
    // Not the usual folder first: the user can connect the disk.
    expect(q.ask).toHaveBeenCalledWith(expect.stringContaining('connect the disk'), ['retry', 'select', 'suggestion', 'quit'], { path: usual, usual: true })
    expect((await openDataFolder(choice(), answers(['suggestion']), 0))?.path).toBe(usual)
  })

  it('waits for a disk after a login', async () => {
    await choice().use(file('disk'))
    await rm(file('disk'), { recursive: true })
    setTimeout(() => void write(file('disk/settings.json'), '{"schema":1}'), 300)
    const q = answers([])
    expect((await openDataFolder(choice(), q, 5000))?.path).toBe(file('disk'))
    expect(q.ask).not.toHaveBeenCalled()
  })

  it('does not ask if WEBSTACK_DATA has the path', async () => {
    await write(file('x'))
    await expect(openDataFolder(choice({ env: { WEBSTACK_DATA: file('x/y') } }), answers([]), 0)).rejects.toThrow('x')
  })
})

describe('FirstFolder', () => {
  const open = async (more: Partial<ConstructorParameters<typeof FirstFolder>[0]> = {}) => {
    const data = new DataFolder(usual)
    const settings = await SettingsStore.open(data)
    const restart = vi.fn()
    const remove = vi.fn(() => Promise.resolve())
    const first = new FirstFolder({ choice: choice(), data, settings, runtimes: { downloads: () => [] }, commandPath: { remove }, restart, ...more })
    return { data, settings, restart, remove, first }
  }

  it.skipIf(!COMPANION)('moves the settings, and deletes what the app made', async () => {
    const { first, settings, restart, remove } = await open()
    await settings.update({ defaults: { tld: 'localhost' } })
    await write(join(usual, 'ca/root-key.pem'))
    await write(join(usual, 'other.txt'))
    await first.clean(COMPANION!)
    expect(existsSync(join(usual, 'ca'))).toBe(true)
    await first.use(file('mine'))
    expect(remove).toHaveBeenCalled()
    expect(restart).toHaveBeenCalled()
    await first.clean(COMPANION!)
    // Not the files of the user.
    expect(await readdir(usual)).toEqual(['other.txt'])
    const moved = await SettingsStore.open(new DataFolder(file('mine')))
    expect(moved.get().defaults.tld).toBe('localhost')
  })

  it('is possible only while the folder has nothing of the user', async () => {
    const { first, settings, data } = await open()
    expect(await first.open()).toBe(true)
    expect(await (await open({ choice: choice({ env: { WEBSTACK_DATA: usual } }) })).first.open()).toBe(false)
    await mkdir(data.projects, { recursive: true })
    expect(await isUnused(data)).toBe(true)
    await write(data.project('shop'))
    expect(await first.open()).toBe(false)
    await expect(first.use(file('mine'))).rejects.toMatchObject({ code: 'IN_USE' })
    await rm(data.projects, { recursive: true })
    await settings.update({ general: { setup_done: true } })
    expect(settings.get()).toEqual(settingsSchema.parse({ schema: 1, general: { setup_done: true } }))
    expect(await first.open()).toBe(false)
  })
})
