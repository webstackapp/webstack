import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { allHostnames, type CommandInput, type NewProject, type Project, type ProjectPatch } from '@shared/project'
import { openCore, type Core } from '../../src/main/core'
import { slug, uniqueId } from '@shared/slug'
import { DataFolder } from '../../src/main/storage/data-folder'

let dir: string
let core: Core
const data = () => new DataFolder(join(dir, 'data'))
const site = async (name: string): Promise<string> => {
  const p = join(dir, 'sites', name)
  await mkdir(p, { recursive: true })
  return p
}
const add = async (name: string, extra: Partial<NewProject> = {}) =>
  core.projects.create({ name, root: await site(name), mode: 'static', ...extra })

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-reg-')))
  core = await openCore(data())
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('slug', () => {
  it.each([['Shop', 'shop'], ['Il mio Caffè!', 'il-mio-caffe'], ['日本', 'project'], ['../..', 'project'], ['CON', 'con-project'], ['-a-', 'a'], ['x'.repeat(90), 'x'.repeat(50)]])(
    '%s', (n, s) => expect(slug(n)).toBe(s))
  it('makes a new ID when one is used', () => expect(uniqueId('Shop', new Set(['shop', 'shop-2']))).toBe('shop-3'))
})

describe('ProjectRegistry', () => {
  it('creates a project with defaults and reads it again', async () => {
    const p = await add('Shop', { mode: 'php', php_line: '8.3' })
    expect(p).toMatchObject({
      id: 'shop', hostnames: ['shop.test'], https: 'redirect', hosts_mode: 'keep',
      server: { type: 'nginx', port: 20_000, manual: false }, php: { line: '8.3' }, web: { timeout_s: 60, index: ['index.php', 'index.html'] },
    })
    expect(await readdir(p.root)).toEqual([])
    expect((await openCore(data())).projects.all()).toEqual([p])
  })

  it('gives a port to each process that serves HTTP (PROC-10)', async () => {
    const web = (id: string, serves_http: CommandInput['serves_http'] = {}): CommandInput => ({ id, name: id, kind: 'process', cmd: 'x', serves_http })
    const p = await add('shop', { mode: 'proxy', commands: [{ ...web('queue'), serves_http: null }, web('next'), web('api', { port: 3000, fixed: true })] })
    const ports = (q: Project) => q.commands.map((c) => c.serves_http?.port)
    expect([p.server.port, ...ports(p), p.proxy_command]).toEqual([20_000, undefined, 20_001, 3000, 'next'])
    expect((await add('blog')).server.port).toBe(20_002)
    // The port of the app does not change, and a caller cannot choose it.
    const q = await core.projects.update('shop', { commands: [web('api'), web('next', { port: 5 }), web('new')] })
    expect([...ports(q), q.proxy_command]).toEqual([20_003, 20_001, 20_004, 'next'])
    expect(ports(await core.projects.newCommandPort('shop', 'next', new Set([20_005])))).toEqual([20_003, 20_006, 20_004])
    expect((await core.projects.update('shop', { proxy_command: 'new' })).proxy_command).toBe('new')
    expect((await core.projects.update('shop', { commands: [web('api')] })).proxy_command).toBe('api')

    const refused = (patch: ProjectPatch, message: RegExp) => expect(core.projects.update('shop', patch)).rejects.toThrow(message)
    await refused({ proxy_command: 'gone' }, /no process "gone"/)
    await refused({ commands: [{ ...web('a'), kind: 'task' }] }, /is a task/)
    await refused({ commands: [web('a', { port: 80, fixed: true }), web('b', { port: 80, fixed: true })] }, /in use in this project/)
    await refused({ web: { proxy_routes: [{ path: '/a', command: 'gone' }] } }, /needs the process "gone"/)
    await refused({ web: { proxy_routes: [{ path: '/a', command: 'api', port: 1 }] } }, /a port or a process/)
  })

  it('keeps the hostname of a process with the project', async () => {
    const vite = (hostname: string): CommandInput => ({ id: 'vite', name: 'Vite', kind: 'process', cmd: 'x', serves_http: { hostname } })
    const { projects } = core
    await add('shop', { commands: [vite('Vite.shop.test')] })
    const hostname = (p: Project) => p.commands[0]!.serves_http!.hostname
    expect(allHostnames(projects.get('shop'))).toEqual(['shop.test', 'vite.shop.test'])
    expect(hostname(await projects.update('shop', { hostnames: ['new.test', 'shop.test'] }))).toBe('vite.new.test')
    await add('blog')
    await expect(projects.update('blog', { hostnames: ['vite.new.test'] })).rejects.toMatchObject({ code: 'HOSTNAME_IN_USE' })
    await expect(projects.update('blog', { commands: [vite('new.test')] })).rejects.toMatchObject({ code: 'HOSTNAME_IN_USE' })
    await expect(projects.update('shop', { commands: [vite('new.test')] })).rejects.toThrow('in the list twice')
  })

  it('gives each project its own ID, hostname and port, also in parallel', async () => {
    const roots = await Promise.all(['a', 'b', 'c'].map(site))
    const all = await Promise.all(roots.map((root) => core.projects.create({ name: 'Same', root, mode: 'static' })))
    expect(all.map((p) => p.id)).toEqual(['same', 'same-2', 'same-3'])
    expect(all.map((p) => p.server.port)).toEqual([20_000, 20_001, 20_002])
    expect(new Set(all.flatMap((p) => p.hostnames)).size).toBe(3)
  })

  it('makes the folder of a new project (PRJ-10)', async () => {
    const root = join(dir, 'new', 'shop')
    const make = (path: string, extra: Partial<NewProject> = {}) =>
      core.projects.create({ name: 'Shop', root: path, mode: 'static', create_folder: true, ...extra })
    expect(await make(root)).toMatchObject({ root })
    expect(await readdir(root)).toEqual([])
    // An empty folder is accepted.
    await make(await site('empty'))

    // A refused project leaves no folder.
    const inside = join(root, 'inner')
    await expect(make(inside)).rejects.toMatchObject({ code: 'FOLDER_IN_USE' })
    await expect(make(join(dir, 'other'), { hostnames: ['shop.test'] })).rejects.toMatchObject({ code: 'HOSTNAME_IN_USE' })
    expect(await readdir(root)).toEqual([])
    expect(await readdir(dir)).not.toContain('other')

    const full = await site('full')
    await writeFile(join(full, 'index.html'), '')
    await expect(make(full)).rejects.toMatchObject({ code: 'INVALID', message: expect.stringContaining('not empty') })
    await expect(make(join(full, 'index.html'))).rejects.toMatchObject({ code: 'INVALID' })
    await expect(make('relative')).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('proposes a free name, folder and hostname (PRJ-12, DOM-2)', async () => {
    const home = join(dir, 'home')
    expect(core.projects.propose({ name: 'My Shop' }, home)).toEqual({ name: 'My Shop', root: join(home, 'Projects', 'my-shop'), hostname: 'my-shop.test' })
    await add('My Shop')
    await core.settings.update({ defaults: { projects_folder: join(dir, 'sites'), tld: 'localhost' } })
    expect(core.projects.propose({ name: 'My Shop' }, home)).toMatchObject({ root: join(dir, 'sites', 'my-shop-2'), hostname: 'my-shop-2.localhost' })
    const root = join(dir, 'Blog')
    expect(core.projects.propose({ root }, home)).toEqual({ name: 'Blog', root, hostname: 'blog.localhost' })
  })

  it('refuses a folder that is, is in, or contains another root (PRJ-17)', async () => {
    const p = await add('outer')
    const inner = join(p.root, 'inner')
    await mkdir(inner)
    const link = join(dir, 'link')
    await symlink(p.root, link, 'junction')
    for (const root of [p.root, inner, join(dir, 'sites'), link, join(dir, 'data'), dir]) {
      await expect(core.projects.create({ name: 'x', root, mode: 'static' })).rejects.toMatchObject({ code: 'FOLDER_IN_USE' })
    }
    // A name that only starts the same is a different folder.
    await expect(add('outer-2')).resolves.toBeTruthy()
  })

  it('refuses a missing folder, a relative path, and PHP without a version', async () => {
    const create = (root: string, mode: 'php' | 'static') => core.projects.create({ name: 'x', root, mode })
    await expect(create(join(dir, 'none'), 'static')).rejects.toMatchObject({ code: 'FOLDER_MISSING' })
    await expect(create('sites', 'static')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(create(await site('p'), 'php')).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('refuses a used hostname, and removes entries of public domains while stopped', async () => {
    const p = await add('one', { hostnames: ['One.test', 'example.com'] })
    expect(p.hostnames).toEqual(['one.test', 'example.com'])
    expect(p.hosts_mode).toBe('remove')
    await expect(add('two', { hostnames: ['ONE.test'] })).rejects.toMatchObject({ code: 'HOSTNAME_IN_USE' })
    const two = await add('two')
    await expect(core.projects.update(two.id, { hostnames: ['two.test', 'one.test'] })).rejects.toMatchObject({ code: 'HOSTNAME_IN_USE' })
    await expect(core.projects.update(two.id, { hostnames: ['two.test', 'two.test'] })).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('merges a change, and keeps the old project when the change is bad', async () => {
    const p = await add('shop', { mode: 'php', php_line: '8.3' })
    const q = await core.projects.update(p.id, { name: 'New name', web: { cors: true }, server: { type: 'apache' } })
    expect(q).toMatchObject({ id: 'shop', name: 'New name', web: { cors: true, timeout_s: 60 }, server: { type: 'apache', port: p.server.port } })
    // The manual config is for one server type (WEB-24).
    expect((await core.projects.update(p.id, { server: { manual: true } })).server).toMatchObject({ type: 'apache', manual: true })
    expect((await core.projects.update(p.id, { server: { type: 'nginx' } })).server).toMatchObject({ type: 'nginx', manual: false })
    expect(await core.projects.update(p.id, { server: { type: 'apache' } })).toEqual(q)
    const bad = [
      { web: { document_root: '../x' } },
      { web: { document_root: '/etc' } },
      { web: { headers: [{ name: 'X-A', value: 'a\nb' }] } },
      { web: { redirects: [{ from: '/a; return 200', to: '/', status: 301 }] } },
      { web: { redirects: [{ from: '/a', to: 'javascript:alert(1)', status: 301 }] } },
      { php: null },
      { id: 'other' },
      { root: '/' },
    ] as object[]
    for (const patch of bad) await expect(core.projects.update(p.id, patch)).rejects.toMatchObject({ code: 'INVALID' })
    expect(core.projects.get(p.id)).toEqual(q)
  })

  it('removes only its own files (PRJ-50, PRJ-51)', async () => {
    const p = await add('shop')
    const other = await add('shop2')
    await writeFile(join(p.root, 'index.html'), 'mine')
    for (const id of [p.id, other.id]) for (const d of [data().projectConfig(id), data().projectLogs(id), data().projectCerts(id)]) await mkdir(d, { recursive: true })
    await core.projects.remove(p.id)
    await expect(core.projects.remove('../..')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await readFile(join(p.root, 'index.html'), 'utf8')).toBe('mine')
    expect(await readdir(data().projects)).toEqual(['shop2.json'])
    expect(await readdir(join(data().path, 'logs/projects'))).toEqual(['shop2'])
    expect((await openCore(data())).projects.all().map((x) => x.id)).toEqual(['shop2'])
  })

  it('shows a missing folder and accepts its new place (PRJ-48)', async () => {
    const p = await add('shop')
    await rm(p.root, { recursive: true })
    expect(await core.projects.list()).toMatchObject([{ folder_missing: true }])
    const root = await site('moved')
    expect((await core.projects.relocate(p.id, root)).root).toBe(root)
    expect(await core.projects.list()).toMatchObject([{ folder_missing: false }])
  })

  it('keeps the good projects when one file is bad, and does not overwrite the bad file', async () => {
    await add('good')
    const bad = data().project('shop')
    await writeFile(bad, '{ "schema": 1, "id": "shop" }')
    core = await openCore(data())
    expect(core.projects.all().map((p) => p.id)).toEqual(['good'])
    expect(core.projects.problems()).toMatchObject([{ file: bad }])
    expect((await add('Shop')).id).toBe('shop-2')
    expect(await readFile(bad, 'utf8')).toBe('{ "schema": 1, "id": "shop" }')
  })
})
