import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShimIndex } from '@shared/rpc/ShimIndex'
import type { Settings } from '@shared/settings'
import { SHIM_GROUPS } from '@shared/tools'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import { openCore, type Core } from '../../src/main/core'
import { Environments } from '../../src/main/runtime/environment'
import { npmPackage } from '../../src/main/runtime/tools'
import type { ClientPrograms } from '../../src/main/services/clients'
import { removePowerShellScripts, writeShims } from '../../src/main/shims/folder'
import { shimNames } from '../../src/main/shims/index-file'
import { Shims } from '../../src/main/shims/shims'
import { DataFolder } from '../../src/main/storage/data-folder'
import { NO_CLIENTS } from '../helpers/companion'
import { COMPANION } from '../helpers/programs'

const windows = process.platform === 'win32'
const exe = (name: string): string => (windows ? `${name}.exe` : name)
let dir: string

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws shims-')))
})
// Windows can keep a program open for a moment after its end.
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

describe('the folder of the shims', () => {
  const write = (names: string[], platform: NodeJS.Platform = process.platform): Promise<void> =>
    writeShims({ dir: join(dir, 'shims'), companion: join(dir, 'companion'), names, platform })
  const files = async (): Promise<string[]> => (await readdir(join(dir, 'shims'))).sort()
  beforeEach(() => writeFile(join(dir, 'companion'), 'one', { mode: 0o755 }))

  it.skipIf(windows)('has a copy of the companion and a link for each command', async () => {
    await write(['php', 'node'])
    expect(await files()).toEqual(['node', 'php', 'webstack'])
    expect(await readlink(join(dir, 'shims', 'php'))).toBe('webstack')
    expect((await stat(join(dir, 'shims', 'php'))).mode & 0o777).toBe(0o755)

    await writeFile(join(dir, 'companion'), 'two')
    await rm(join(dir, 'shims', 'node'))
    await symlink('/usr/bin/node', join(dir, 'shims', 'node'))
    await write(['node'])
    expect(await files()).toEqual(['node', 'webstack'])
    expect(await readFile(join(dir, 'shims', 'node'), 'utf8')).toBe('two')
  })

  it('changes nothing if all is correct', async () => {
    await write(['php'])
    const old = new Date(1e12)
    await utimes(join(dir, 'shims', exe('webstack')), old, old)
    await write(['php'])
    expect((await stat(join(dir, 'shims', exe('php')))).mtime).toEqual(old)
  })

  it('has programs on Windows, not links that need special rights', async () => {
    await write(['php', 'node'], 'win32')
    expect(await files()).toEqual(['node.exe', 'php.exe', 'webstack.exe'])
    await writeFile(join(dir, 'companion'), 'two')
    await writeFile(join(dir, 'shims', 'x.exe.1234.old'), '')
    await write(['php'], 'win32')
    expect(await files()).toEqual(['php.exe', 'webstack.exe'])
    expect(await readFile(join(dir, 'shims', 'php.exe'), 'utf8')).toBe('two')
  })

  it('removes the PowerShell scripts of global npm packages', async () => {
    for (const name of ['a', 'a.cmd', 'a.ps1', 'b.ps1']) await writeFile(join(dir, name), '')
    await removePowerShellScripts(dir)
    expect((await readdir(dir)).filter((name) => /^[ab]($|\.)/.test(name)).sort()).toEqual(['a', 'a.cmd', 'b.ps1'])
    await removePowerShellScripts(join(dir, 'none'))
  })
})

describe('the shims of the app', () => {
  let core: Core
  let builds: Builds & { lines: (pkg: string) => string[] }
  let lines: Record<string, string[]>
  let shims: Shims
  let env: Record<string, string>
  let clients: ClientPrograms
  const NODE = process.execPath

  beforeEach(async () => {
    core = await openCore(new DataFolder(join(dir, 'data')))
    // A Node build with an npm package.
    const node = join(dir, 'node', ...(windows ? [] : ['bin']), exe('node'))
    await mkdir(dirname(node), { recursive: true })
    await (windows ? copyFile(NODE, node) : symlink(NODE, node))
    await mkdir(join(npmPackage(node, process.platform), 'bin'), { recursive: true })
    await writeFile(join(npmPackage(node, process.platform), 'bin', 'npm-cli.js'), `console.log('npm', process.argv.slice(2).join())`)
    // Node is also the program of PHP here, so the test needs no PHP.
    const php = { path: '/b/php', version: '8.3.9', php: node, fpm: null, cgi: null, extDir: '/b/php/ext', extensions: [] }
    lines = { node: ['24'] }
    builds = {
      ...NO_BUILDS,
      lines: (pkg) => lines[pkg] ?? [],
      php: (line) => (line === '8.3' ? php : null),
      node: (line) => (line === '24' ? { path: join(dir, 'node'), version: '24.0.0', exe: node } : null),
    }
    const environments = new Environments({
      clients: () => clients, data: core.data, builds, platform: process.platform, mail: () => null as never,
      trust: () => Promise.resolve({ cafile: null, env: { NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') } }), routes: { ports: () => ({ http: 80, https: 443 }) },
    })
    shims = new Shims({ ...core, builds, environments, companion: COMPANION ?? join(dir, 'none') })
    env = {}
    clients = NO_CLIENTS
    for (const name of ['shop', 'old']) await mkdir(join(dir, name))
    await core.projects.create({ name: 'Shop', root: join(dir, 'shop'), mode: 'php', php_line: '8.3' })
    await core.projects.create({ name: 'Old', root: join(dir, 'old'), mode: 'php', php_line: '7.4' })
  })

  const index = async (): Promise<ShimIndex> => JSON.parse(await readFile(core.data.shimIndex, 'utf8')) as ShimIndex
  const settings = (patch: Partial<Settings['shims']>): Promise<unknown> => core.settings.update({ shims: patch })
  /** Runs a shim as a terminal does. */
  const run = (name: string, folder: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const path = [core.data.shims, join(dir, 'system')].join(delimiter)
      const system = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(systemroot|temp|tmp)$/i.test(k)))
      execFile(join(core.data.shims, exe(name)), args, { cwd: join(dir, folder), env: { ...system, PATH: path, ...env } }, (e, stdout, stderr) =>
        resolve({ code: e ? Number(e.code ?? -1) : 0, stdout: stdout.trim(), stderr: stderr.trim() }))
    })
  const print = (name: string): string[] => ['-e', `console.log(process.env['${name}'] ?? 'none')`]

  it('has the versions of each project and the default versions', async () => {
    lines = {}
    await core.settings.update({ defaults: { php_line: '8.3', node_line: null } })
    await shims.start()
    const { default: outside, projects } = await index()
    const shop = projects.find((p) => p.id === 'shop')!
    expect(shop).toMatchObject({ name: 'Shop', root: join(dir, 'shop') })
    expect(shop.scope.env).toMatchObject({ WEBSTACK_PROJECT_ID: 'shop', PHPRC: core.data.projectConfig('shop') })
    expect(shop.scope.defaults['PGGSSENCMODE']).toBe(process.platform === 'darwin' ? 'disable' : undefined)
    expect(outside.defaults['MIBS']).toBe(process.platform === 'darwin' ? '' : undefined)
    expect(shop.scope.programs['php']).toMatchObject({ title: 'PHP 8.3.9', default: false, optional: false })
    expect(shop.scope.programs).not.toHaveProperty('node')
    expect(projects.find((p) => p.id === 'old')!.scope.programs['php']).toMatchObject({ title: 'PHP 7.4', argv: [] })
    expect(outside.env['PHPRC']).toBe(core.data.defaults.config)
    expect(outside.env).not.toHaveProperty('WEBSTACK_PROJECT_ID')
    expect(outside.programs['composer']).toMatchObject({ argv: [], optional: true })
    if (!windows) expect((await stat(core.data.shimIndex)).mode & 0o077).toBe(0)
  })

  it('writes a change that waits when the app quits, and then nothing more', async () => {
    await shims.start()
    await settings({ php: false })
    await shims.close()
    expect(Object.keys((await index()).default.programs)).not.toContain('php')
    await rm(core.data.shims, { recursive: true, force: true })
    await settings({ php: true })
    await shims.update()
    expect(existsSync(core.data.shims)).toBe(false)
  })

  it('uses the newest installed versions as the default ones', async () => {
    const title = async (name: string): Promise<string | undefined> => (await index()).default.programs[name]?.title
    lines = { php: ['8.3', '7.4'], node: ['25', '24', '22'] }
    await shims.start()
    expect(await title('php')).toBe('PHP 8.3.9')
    expect(await title('node')).toBe('Node 24.0.0')
    await core.settings.update({ defaults: { php_line: '7.4' } })
    await shims.update()
    expect(await title('php')).toBe('PHP 7.4')
    lines = {}
    await core.settings.update({ defaults: { php_line: null } })
    await shims.update()
    expect((await index()).default.programs).toEqual({})
  })

  it('has only the groups that are on (CLI-11)', async () => {
    expect(shimNames({ php: true, node: false, database: false })).toEqual(['php', 'composer'])
    lines = {}
    await shims.start()
    await settings({ php: false })
    await vi.waitFor(async () => expect((await index()).projects[0]!.scope.programs).toEqual({}))
    await vi.waitFor(async () => expect(await readdir(core.data.shims)).not.toContain(exe('php')))
  })

  it('does not write before the companion is ready', async () => {
    await shims.update()
    expect(existsSync(core.data.shimIndex)).toBe(false)
  })

  it('puts global npm packages in one folder', async () => {
    await shims.start()
    const npmrc = join(npmPackage(builds.node('24')!.exe, process.platform), 'npmrc')
    expect(await readFile(npmrc, 'utf8')).toBe(`prefix = "${core.data.npm.replaceAll('\\', '/')}"\n`)
  })

  // Windows checks each new program at its first start, which can need seconds.
  describe.skipIf(!COMPANION)('in a terminal', { timeout: 30_000 }, () => {
    it('start the program of the folder', async () => {
      await core.settings.update({ defaults: { node_line: '24' } })
      await core.projects.update('shop', { env: [{ name: 'APP_ENV', value: 'local', secret: false }] })
      await shims.start()
      expect(await run('php', 'shop', ...print('WEBSTACK_URL'))).toMatchObject({ code: 0, stdout: 'https://shop.test/' })
      expect((await run('php', 'shop', ...print('APP_ENV'))).stdout).toBe('local')
      env = { APP_ENV: 'testing' }
      expect((await run('php', 'shop', ...print('APP_ENV'))).stdout).toBe('testing')
      // The project has no Node line.
      expect((await run('npm', 'shop', 'install', 'a b')).stdout).toBe('npm install,a b')
      await mkdir(core.data.npm, { recursive: true })
      for (const name of ['x.cmd', 'x.ps1']) await writeFile(join(core.data.npm, name), '')
      await run('npm', 'shop', 'install', '-g', 'x')
      expect(await readdir(core.data.npm)).toEqual(windows ? ['x.cmd'] : ['x.cmd', 'x.ps1'])
      expect((await run('node', '.', ...print('WEBSTACK_URL'))).stdout).toBe('none')
      expect((await run('node', '.', ...print('NODE_EXTRA_CA_CERTS'))).stdout).toBe(join(dir, 'ca.pem'))
      expect((await run('node', '.', '-e', 'process.exit(9)')).code).toBe(9)
    })

    it('say what is not installed', async () => {
      await shims.start()
      expect(await run('php', 'old', '-v')).toEqual({ code: 127, stdout: '', stderr: 'Webstack: PHP 7.4 is not installed. To install it, open the project "Old" in Webstack.' })
      expect((await run('composer', 'shop')).stderr).toContain('Composer is not installed')
    })

    it('start the program of the system if Webstack has no version', async () => {
      await mkdir(join(dir, 'system'))
      await (windows ? copyFile : symlink)(NODE, join(dir, 'system', exe('php')))
      await shims.start()
      expect((await run('php', '.', '-p', '1 + 1')).stdout).toBe('2')
      lines = {}
      await shims.update()
      expect(await run('node', '.')).toMatchObject({ code: 127, stderr: 'Webstack: no version of node is installed, and PATH has no other node. To install one, open Runtimes in Webstack.' })
    })

    it('say where the programs for databases work', async () => {
      await settings({ database: true })
      await shims.start()
      for (const name of SHIM_GROUPS.database) {
        expect((await run(name, '.')).stderr).toBe(`Webstack: ${name} works only in the folder of a project that uses a database for it, and PATH has no other ${name}.`)
      }
    })

    it('start the programs for the databases of the project (SVC-32)', async () => {
      const file = join(core.data.programFolders('shop').clients, 'mysql', 'my.cnf')
      clients = { programs: [{ name: 'psql', argv: [builds.node('24')!.exe], env: { PGHOST: '127.0.0.1' }, version: '17.2' }], missing: new Map([['mysql', 'MySQL 8.4']]), files: { [file]: 'x' } }
      await settings({ database: true })
      await shims.start()
      expect((await run('psql', 'shop', ...print('PGHOST'))).stdout).toBe('127.0.0.1')
      env = { PGHOST: 'db.test' }
      expect((await run('psql', 'shop', ...print('PGHOST'))).stdout).toBe('db.test')
      expect((await run('mysql', 'shop')).stderr).toContain('MySQL 8.4 is not installed')
      expect(existsSync(file)).toBe(true)
      clients = NO_CLIENTS
      await shims.update()
      expect(existsSync(file)).toBe(false)
      expect((await run('psql', 'shop')).code).toBe(127)
    })

    it('follow the changes of a project', async () => {
      await shims.start()
      await core.projects.update('old', { php: { line: '8.3', workers: 1 } })
      await vi.waitFor(async () => expect((await run('php', 'old', '-p', '1')).stdout).toBe('1'), 5000)
    })
  })

  it('does not stop the app if it cannot write', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const broken = new Shims({ ...core, builds, environments: { project: () => Promise.reject(new Error('x')), defaults: () => Promise.reject(new Error('x')) }, companion: '/none' })
    await broken.start()
    expect(error).toHaveBeenCalledWith('shims: x')
    error.mockRestore()
  })
})
