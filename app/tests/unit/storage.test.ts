import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { DataFolder, usualDataFolder } from '../../src/main/storage/data-folder'
import { readJson, writeFileAtomic } from '../../src/main/storage/json-file'
import { SettingsStore } from '../../src/main/storage/settings'

let dir: string
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), 'ws-storage-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('usualDataFolder', () => {
  it('is the standard folder of each system', () => {
    expect(usualDataFolder({}, 'linux', '/home/dev')).toBe(join('/home/dev', '.local/share', 'webstack'))
    expect(usualDataFolder({ XDG_DATA_HOME: '/d' }, 'linux', '/home/dev')).toBe(join('/d', 'webstack'))
    expect(usualDataFolder({ XDG_DATA_HOME: 'd' }, 'linux', '/home/dev')).toBe(join('/home/dev', '.local/share', 'webstack'))
    expect(usualDataFolder({}, 'darwin', '/Users/dev')).toBe(join('/Users/dev', 'Library/Application Support/Webstack'))
    expect(usualDataFolder({}, 'win32', 'C:\\Users\\dev')).toBe('C:\\Webstack')
  })
})

describe('writeFileAtomic', () => {
  it('replaces the file, for the user only, and leaves no temporary file', async () => {
    const f = join(dir, 'sub', 'a.json')
    await writeFileAtomic(f, 'one')
    await writeFileAtomic(f, 'two')
    expect(await readFile(f, 'utf8')).toBe('two')
    expect(await readdir(join(dir, 'sub'))).toEqual(['a.json'])
    if (process.platform !== 'win32') expect((await stat(f)).mode & 0o777).toBe(0o600)
  })

  it('replaces a file that another program closes after a short time', async () => {
    const f = join(dir, 'a.json')
    await writeFileAtomic(f, 'old')
    const reader = await open(f, 'r')
    // Windows refuses the rename until the reader closes the file.
    const closed = sleep(300).then(() => reader.close())
    await writeFileAtomic(f, 'new')
    await closed
    expect(await readFile(f, 'utf8')).toBe('new')
    expect(await readdir(dir)).toEqual(['a.json'])
  })
})

describe('readJson', () => {
  const schema = z.object({ schema: z.literal(3), title: z.string() })
  const read = (file: string) =>
    readJson(file, {
      schema,
      version: 3,
      migrations: { 1: (o) => ({ title: o['name'] }), 2: (o) => ({ title: `${String(o['title'])}!` }) },
      backups: join(dir, 'backups'),
    })

  it('returns null for a missing file', async () => expect(await read(join(dir, 'none.json'))).toBeNull())

  it('migrates step by step and keeps a backup (DATA-2)', async () => {
    const f = join(dir, 'x.json')
    const old = '{"schema":1,"name":"a"}'
    await writeFile(f, old)
    expect(await read(f)).toEqual({ schema: 3, title: 'a!' })
    expect(JSON.parse(await readFile(f, 'utf8'))).toEqual({ schema: 3, title: 'a!' })
    const [backup] = await readdir(join(dir, 'backups'))
    expect(backup).toMatch(/^x\.schema1\./)
    expect(await readFile(join(dir, 'backups', backup!), 'utf8')).toBe(old)
  })

  it('refuses a newer schema, bad JSON and bad content, and does not change the file', async () => {
    const f = join(dir, 'x.json')
    for (const [content, code] of [
      ['{"schema":4,"title":"a"}', 'NEWER_SCHEMA'],
      ['{"schema":3,', 'INVALID'],
      ['{"title":"a"}', 'INVALID'],
      ['null', 'INVALID'],
      ['{"schema":3,"title":5}', 'INVALID'],
    ] as const) {
      await writeFile(f, content)
      await expect(read(f)).rejects.toMatchObject({ code })
      expect(await readFile(f, 'utf8')).toBe(content)
    }
  })
})

describe('SettingsStore', () => {
  it('keeps each of two changes at the same time, also if one is refused', async () => {
    const data = new DataFolder(dir)
    const s = await SettingsStore.open(data)
    const bad = s.update({ network: { http_port: -1 } })
    const both = Promise.all([s.update({ notifications: { port: false } }), s.update({ general: { close_to_tray: false } })])
    await expect(bad).rejects.toMatchObject({ code: 'INVALID' })
    await both
    expect(s.get()).toMatchObject({ general: { close_to_tray: false }, notifications: { port: false } })
    expect((await SettingsStore.open(data)).get()).toEqual(s.get())
  })

  it('has defaults, saves changes, and refuses bad values', async () => {
    const data = new DataFolder(dir)
    const s = await SettingsStore.open(data)
    expect(s.get().defaults).toMatchObject({ tld: 'test', server: 'nginx', https: true })
    await s.update({ defaults: { tld: 'localhost' } })
    await expect(s.update({ defaults: { tld: 'a b' } })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(s.update({ network: { port_min: 30_000 } })).rejects.toMatchObject({ code: 'INVALID' })
    expect((await SettingsStore.open(data)).get()).toEqual(s.get())
    expect(s.get().defaults.tld).toBe('localhost')
  })
})
