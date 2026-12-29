import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { CommandInput, Project } from '@shared/project'
import { NO_BUILDS } from '../../src/main/builds'
import { openCore, type Core } from '../../src/main/core'
import { duplicate, movePaths } from '../../src/main/projects/duplicate'
import { Services } from '../../src/main/services/services'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion } from '../helpers/companion'

let dir: string
let core: Core
let services: Services
let shop: Project
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-copy-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  services = new Services({ ...core, companion: new FakeCompanion(), builds: NO_BUILDS, env: { PATH: '/bin' } })
  await mkdir(join(dir, 'shop'))
  const web = (id: string, serves_http: CommandInput['serves_http']): CommandInput => ({ id, name: id, kind: 'process', cmd: 'x', serves_http })
  await core.projects.create({
    name: 'Shop', root: join(dir, 'shop'), mode: 'php', php_line: '8.3', server: 'apache', hostnames: ['shop.test', 'www.shop.test', 'other.test'],
    web: { document_root: 'public', proxy_routes: [{ path: '/ws', command: 'vite' }] },
    commands: [web('vite', { hostname: 'vite.{hostname}' }), web('api', { port: 3000, fixed: true, hostname: 'api.other.test' })],
  })
  shop = await core.projects.update('shop', {
    php: { settings: { memory_limit: '1G' }, workers: 9 }, env: [{ name: 'KEY', value: 'x', secret: true }], server: { manual: true }, pinned: true, autostart: true,
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const copy = (more: object = {}): Promise<Project> =>
  duplicate({ ...core, services }, 'shop', { name: 'Blog', root: join(dir, 'blog'), hostname: 'blog.test', ...more })

it('has the same settings, with its own ID, addresses and ports', async () => {
  const blog = await copy()
  expect(blog).toMatchObject({
    id: 'blog', name: 'Blog', root: join(dir, 'blog'), pinned: false, autostart: true, env: shop.env, php: shop.php, web: shop.web,
    server: { type: 'apache', manual: true }, hostnames: ['blog.test', 'www.blog.test'], proxy_command: 'vite',
  })
  expect(blog.commands.map((c) => c.serves_http?.hostname)).toEqual(['vite.blog.test', 'api.blog.test'])
  // The user selected the port 3000 for the program.
  expect(blog.commands[1]!.serves_http!.port).toBe(3000)
  const ports = [shop, blog].flatMap((p) => [p.server.port, p.commands[0]!.serves_http!.port])
  expect(new Set(ports).size).toBe(4)
  expect((await stat(blog.root)).isDirectory()).toBe(true)
  expect(core.projects.get('shop')).toEqual(shop)
})

it('copies the files of the user, with the new folders in them', async () => {
  const { data } = core
  const from = data.projectUserConfig('shop')
  for (const d of ['apache', 'php']) await mkdir(join(from, d), { recursive: true })
  await writeFile(join(from, 'apache/manual.conf'), `DocumentRoot "${shop.root}/public"\nInclude "${data.projectConfig('shop')}/managed.conf"\n`)
  await writeFile(join(from, 'apache/manual.2026-12-01T10-00-00.conf'), 'old')
  await writeFile(join(from, 'php/php.ini'), 'precision = 5\n')
  const extension = { id: 'spx', file: 'spx.so', type: 'php' as const, line: '8.3', on: true }
  await mkdir(join(data.projectExtensions('shop'), 'spx'), { recursive: true })
  await writeFile(join(data.projectExtensions('shop'), 'spx/spx.so'), 'code')
  await core.projects.setCustomExtensions('shop', [extension])

  const blog = await copy()
  const to = data.projectUserConfig('blog')
  expect(await readdir(join(to, 'apache'))).toEqual(['manual.conf'])
  expect(await readFile(join(to, 'apache/manual.conf'), 'utf8')).toBe(`DocumentRoot "${blog.root}/public"\nInclude "${data.projectConfig('blog')}/managed.conf"\n`)
  expect(await readFile(join(to, 'php/php.ini'), 'utf8')).toBe('precision = 5\n')
  expect(blog.php!.custom_extensions).toEqual([extension])
  expect(await readFile(join(data.projectExtensions('blog'), 'spx/spx.so'), 'utf8')).toBe('code')
})

it('gets new databases in the same services', async () => {
  const shared = await services.attach('shop', { service: 'mysql', line: '8.4', dedicated: false })
  const own = await services.attach('shop', { service: 'postgresql', line: '17', dedicated: true })
  await services.attach('shop', { service: 'redis', line: '9', dedicated: false })
  const blog = await copy()
  expect(blog.services).toHaveLength(3)
  expect(blog.services[0]).toMatchObject({ instance: shared.id, account: { databases: ['blog'], user: 'blog' } })
  expect(blog.services[1]!.instance).not.toBe(own.id)
  expect(core.instances.get(blog.services[1]!.instance)).toMatchObject({ service: 'postgresql', line: '17', project: 'blog' })
  expect(blog.services[0]!.account!.password).not.toBe(core.projects.get('shop').services[0]!.account!.password)
})

it('uses an existing folder, and refuses one of a project and a used address', async () => {
  await mkdir(join(dir, 'clone'))
  await writeFile(join(dir, 'clone/index.php'), '')
  await expect(copy({ root: shop.root })).rejects.toThrow('is the folder of the project "Shop"')
  await expect(copy({ hostname: 'www.shop.test' })).rejects.toThrow('uses the hostname')
  await expect(copy({ root: 'clone' })).rejects.toThrow('absolute')
  expect(core.projects.all()).toHaveLength(1)
  expect((await copy({ root: join(dir, 'clone') })).root).toBe(join(dir, 'clone'))
})

it('movePaths changes complete paths only', () => {
  expect(movePaths('"C:/s/shop/a" C:\\s\\shop C:/s/shop-2 C:/s/shop.old', [['C:\\s\\shop', 'D:\\blog']])).toBe('"D:/blog/a" D:\\blog C:/s/shop-2 C:/s/shop.old')
  expect(movePaths('/s/shop;/s/shop/data', [['/s/shop', '/n'], ['/s/shop/data', '/d']])).toBe('/n;/d')
})
