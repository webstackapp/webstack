import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { configFileAt, type ConfigFileId } from '@shared/config-file'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import { openCore, type Core } from '../../src/main/core'
import { ConfigFiles } from '../../src/main/editor/files'
import { ProjectRunner } from '../../src/main/runtime/runner'
import { Services } from '../../src/main/services/services'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion, NO_SERVICES, noMail } from '../helpers/companion'

const builds: Builds = {
  ...NO_BUILDS,
  nginx: () => ({ path: '/b/nginx', version: '1.30.0', exe: '/b/nginx/nginx' }),
  service: () => ({ path: '/b/valkey', version: '9.0.1', server: '/b/valkey/server', client: null, dump: null, restore: null, init: null, initSql: [], share: null, stop: { method: 'signal' } }),
  caddy: () => ({ path: '/b/caddy', version: '2.11.9', exe: '/b/caddy/caddy' }),
}

let dir: string
let core: Core
let companion: FakeCompanion
let files: ConfigFiles
let runner: ProjectRunner
let services: Services
const make = (b: Builds) => {
  companion = new FakeCompanion()
  const none = () => Promise.resolve()
  runner = new ProjectRunner({
    ...core, services: NO_SERVICES, blockedMail: noMail(core), companion, builds: b, platform: 'linux', env: {}, watch: () => () => undefined,
    routes: { ports: () => ({ http: 80, https: 443 }), startProject: none, addProject: none, removeProject: none, sync: none },
    hosts: { addProject: none, removeProject: none },
    trust: () => Promise.resolve({ cafile: null, env: {} }),
  })
  services = new Services({ ...core, companion, builds: b, platform: 'linux', env: {} })
  files = new ConfigFiles({ ...core, runner, services })
}
const user = (file: string) => join(dir, 'data/config/projects/shop/user', file)

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-edit-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  make(builds)
  await mkdir(join(dir, 'shop'))
  await core.projects.create({ name: 'shop', root: join(dir, 'shop'), mode: 'static' })
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('ConfigFiles', () => {
  it('saves a file, checks it and keeps the last valid content (EDT-4, EDT-5)', async () => {
    const first = await files.read('shop', 'nginx/server.conf')
    expect(first).toMatchObject({ owner: 'shop', path: user('nginx/server.conf'), valid: null, manual: false })
    expect(first.text).toMatch(/^# Webstack creates this file/)
    expect(await files.save('shop', 'nginx/server.conf', '# good\r\n', first.text)).toEqual({ error: null, problem: null })
    expect(await readFile(user('nginx/server.conf'), 'utf8')).toBe('# good\r\n')

    companion.configError = `nginx: [emerg] bad in ${user('nginx/server.conf')}:1`
    const { error } = await files.save('shop', 'nginx/server.conf', 'bad', '# good\r\n')
    expect(error).toEqual({ message: 'bad', file: user('nginx/server.conf'), line: 1 })
    expect(configFileAt('shop', error!.file)).toBe('nginx/server.conf')
    expect(await files.read('shop', 'nginx/server.conf')).toMatchObject({ text: 'bad', valid: '# good\r\n' })
  })

  it('keeps the last valid content also while the project is up', async () => {
    await runner.start('shop')
    const { text, valid } = await files.read('shop', 'nginx/server.conf')
    expect(valid).toBe(text)
    companion.configError = 'bad'
    await files.save('shop', 'nginx/server.conf', 'bad', text)
    expect(await files.read('shop', 'nginx/server.conf')).toMatchObject({ text: 'bad', valid: text })
    expect(runner.status('shop').state).toBe('running')
  })

  it('does not write over a change on disk (EDT-8)', async () => {
    const { text } = await files.read('shop', 'php/php.ini')
    await writeFile(user('php/php.ini'), 'x = 1')
    await expect(files.save('shop', 'php/php.ini', 'x = 2', text)).rejects.toMatchObject({ code: 'CHANGED' })
    expect(await readFile(user('php/php.ini'), 'utf8')).toBe('x = 1')
  })

  it('saves without a check if the server is not installed', async () => {
    make(NO_BUILDS)
    const { text } = await files.read('shop', 'nginx/top.conf')
    expect(await files.save('shop', 'nginx/top.conf', '# x', text)).toEqual({ error: null, problem: 'Caddy is not installed.' })
    expect(await readFile(user('nginx/top.conf'), 'utf8')).toBe('# x')
    await expect(files.read('shop', 'nginx/generated')).rejects.toMatchObject({ code: 'BUILD_MISSING' })
  })

  it('refuses text that a save would damage', async () => {
    await files.read('shop', 'nginx/server.conf')
    await writeFile(user('nginx/server.conf'), Buffer.from([0x23, 0xe9, 0x0a]))
    await expect(files.read('shop', 'nginx/server.conf')).rejects.toMatchObject({ code: 'INVALID' })
  })

  it.skipIf(process.platform === 'win32')('keeps a link to a file in a different folder', async () => {
    const { text } = await files.read('shop', 'nginx/server.conf')
    const target = join(dir, 'mine.conf')
    await writeFile(target, text)
    await rm(user('nginx/server.conf'))
    await symlink(target, user('nginx/server.conf'))
    await files.save('shop', 'nginx/server.conf', '# x', text)
    expect(await readFile(target, 'utf8')).toBe('# x')
    expect((await lstat(user('nginx/server.conf'))).isSymbolicLink()).toBe(true)
  })

  it('shows the generated config, and compares the manual file with it (EDT-1, EDT-6)', async () => {
    const generated = await files.read('shop', 'nginx/generated')
    expect(generated.text).toContain('server_name shop.test;')
    await expect(files.save('shop', 'nginx/generated', 'x', generated.text)).rejects.toMatchObject({ code: 'INVALID' })
    await expect(files.read('shop', 'nginx/manual.conf')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(files.compare('shop')).rejects.toMatchObject({ code: 'INVALID' })

    await runner.setManual('shop', true)
    const manual = await files.read('shop', 'nginx/manual.conf')
    expect(manual.manual).toBe(true)
    expect(await files.compare('shop')).toBe(manual.text)
    await core.projects.update('shop', { web: { directory_listing: true } })
    expect(await files.compare('shop')).not.toBe(manual.text)
  })

  it('saves the settings of a service, and says that it needs a restart (SVC-15)', async () => {
    const { id } = await services.add('redis', '9')
    const restart = () => services.list().instances[0]!.restart
    const file = join(dir, 'data/config/instances', id, 'user.conf')
    const first = await files.read(id, 'redis/user.conf')
    expect(first).toMatchObject({ owner: 'Redis-compatible', path: file, valid: null })
    expect(first.text).toContain('# maxmemory 256mb')
    await files.save(id, 'redis/user.conf', '# a\n', first.text)
    expect(restart()).toBe(false)

    await services.start(id)
    expect(await files.save(id, 'redis/user.conf', 'maxmemory 1mb\n', '# a\n')).toEqual({ error: null, problem: null })
    expect(restart()).toBe(true)
    await services.restart(id)
    expect(restart()).toBe(false)
    // A different editor changed it.
    await writeFile(file, '# b\n')
    await files.read(id, 'redis/user.conf')
    expect(restart()).toBe(true)
    await expect(files.save(id, 'redis/user.conf', 'x', 'maxmemory 1mb\n')).rejects.toMatchObject({ code: 'CHANGED' })
    await services.stop(id)
  })

  it('opens no other file', async () => {
    for (const file of ['apache/generated', '../shop.json', 'nginx/manual.2026.conf', 'php/generated', 5]) {
      await expect(files.path('shop', file as ConfigFileId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    const { id } = await services.add('redis', '9')
    for (const file of ['mysql/user.cnf', 'redis/server.conf', 'php/php.ini']) {
      await expect(files.path(id, file as ConfigFileId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    await expect(files.path('shop', 'redis/user.conf')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(files.path('other', 'php/php.ini')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('configFileAt', () => {
  it('finds the file of a path', () => {
    const at = (path: string | null) => configFileAt('shop', path)
    expect(at('/d/config/projects/shop/user/nginx/server.conf')).toBe('nginx/server.conf')
    expect(at('C:\\Webstack\\config\\projects\\shop\\user\\php\\php.ini')).toBe('php/php.ini')
    expect(at('/d/config/projects/shop/nginx.conf')).toBe('nginx/generated')
    expect(at('/d/config/projects/shop/httpd.conf')).toBe('apache/generated')
    for (const path of [null, '/x', '/d/config/projects/blog/nginx.conf', '/d/config/projects/shop/managed-http.conf', '/d/config/projects/shop/user/nginx/generated']) {
      expect(at(path)).toBeNull()
    }
  })
})
