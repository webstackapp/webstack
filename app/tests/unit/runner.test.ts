import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NewProject } from '@shared/project'
import type { ProjectState, ProjectStatus } from '@shared/status'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import type { PhpBuild } from '../../src/main/config/php'
import { openCore, type Core } from '../../src/main/core'
import { baseEnv } from '../../src/main/runtime/env'
import { lastLine, reason, rotate, socketFolder, socketPath, whyStopped } from '../../src/main/runtime/files'
import { ProjectRunner, type Hosts, type Routes } from '../../src/main/runtime/runner'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion, NO_SERVICES, noMail } from '../helpers/companion'

const builds: Builds = {
  ...NO_BUILDS,
  php: (line, build) => ({
    path: `/b/php/${line}`, version: build ?? `${line}.9`, php: '/b/php/php', fpm: '/b/php/php-fpm', cgi: '/b/php/php-cgi', extDir: '/b/php/ext', extensions: [], opensslConf: '/b/php/openssl.cnf',
  }),
  nginx: () => ({ path: '/b/nginx', version: '1.30.0', exe: '/b/nginx/nginx' }),
  apache: () => ({ path: '/b/httpd', version: '2.4.66', exe: '/b/httpd/bin/httpd' }),
  caddy: () => ({ path: '/b/caddy', version: '2.11.9', exe: '/b/caddy/caddy' }),
}

let dir: string
let core: Core
let companion: FakeCompanion
let runner: ProjectRunner
let states: ProjectState[]
/** The folders that the runner watches now. */
let watched: string[]
const watch = (dirs: string[]) => {
  watched = dirs
  return () => void (watched = [])
}
/** Projects with a route, and their port for HTTPS requests. */
let routed: Map<string, number | null>
let named: Set<string>
/** Projects that got the page of a project that starts. */
let starting: string[]

const trust = () => Promise.resolve({ cafile: '/d/ca/php-ca.pem', env: { NODE_EXTRA_CA_CERTS: '/d/ca/root.pem' } })
const make = (platform: NodeJS.Platform, b = builds, blockedMail = noMail(core)) => {
  companion = new FakeCompanion()
  routed = new Map()
  named = new Set()
  starting = []
  const routes: Routes = {
    ports: () => ({ http: 80, https: 443 }),
    startProject: (id) => Promise.resolve(void starting.push(id)),
    addProject: (id, tls) => Promise.resolve(void routed.set(id, tls)),
    removeProject: (id) => Promise.resolve(void routed.delete(id)),
    sync: () => Promise.resolve(),
  }
  const hosts: Hosts = {
    addProject: (id) => Promise.resolve(void named.add(id)),
    removeProject: (id) => Promise.resolve(void named.delete(id)),
  }
  runner = new ProjectRunner({ ...core, services: NO_SERVICES, blockedMail, routes, hosts, trust, companion, builds: b, platform, env: { PATH: '/bin', SECRET: 'x' }, watch })
  states = []
  runner.on('status', (s) => states.at(-1) !== s.state && states.push(s.state))
}
const add = async (name: string, extra: Partial<NewProject> = {}) => {
  const root = join(dir, 'sites', name)
  await mkdir(root, { recursive: true })
  return core.projects.create({ name, root, mode: 'php', php_line: '8.3', ...extra })
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-run-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  make('linux')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('ProjectRunner', () => {
  it('lists the extensions of the installed build with the choices of the project (PHP-6)', async () => {
    const extensions: PhpBuild['extensions'] = [
      { name: 'json', type: 'builtin' }, { name: 'intl', type: 'php', default: true }, { name: 'redis', type: 'php' },
    ]
    make('linux', { ...builds, php: (line, build) => (line === '8.3' ? { ...builds.php(line, build)!, extensions } : null) })
    const p = await add('shop')
    await core.projects.update(p.id, { php: { extensions: { intl: false, redis: true } } })
    expect(runner.extensions(p.id)).toEqual([
      { name: 'json', always: true, on: true }, { name: 'intl', always: false, on: false }, { name: 'redis', always: false, on: true },
    ])
    await core.projects.update(p.id, { php: { line: '7.4' } })
    expect(runner.extensions(p.id)).toBeNull()
  })

  it('starts PHP and then nginx, and stops them in reverse order (PRJ-31, PRJ-33)', async () => {
    const p = await add('shop')
    await core.projects.update(p.id, { env: [{ name: 'APP_ENV', value: 'local', secret: false }] })
    await runner.start('shop')
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.run php', 'proc.start project:shop/php', 'proc.start project:shop/nginx'])
    expect(states).toEqual(['starting', 'running'])
    expect(starting).toEqual(['shop'])
    expect(runner.status('shop').parts.map((x) => [x.name, x.ok])).toEqual([['PHP', true], ['nginx', true]])
    const php = companion.running.get('project:shop/php')!
    expect(php.env).toEqual({ PATH: '/bin', NODE_EXTRA_CA_CERTS: '/d/ca/root.pem', OPENSSL_CONF: '/b/php/openssl.cnf', APP_ENV: 'local', PHP_INI_SCAN_DIR: join(dir, 'data/config/projects/shop/user/php') })
    expect(companion.running.get('project:shop/nginx')!.env).toEqual({ PATH: '/bin', NODE_EXTRA_CA_CERTS: '/d/ca/root.pem' })
    expect(await readFile(join(dir, 'data/config/projects/shop/php.ini'), 'utf8')).toMatch(/^openssl\.cafile = '.*php-ca\.pem'$/m)
    expect(await readFile(join(dir, 'data/config/projects/shop/nginx.conf'), 'utf8')).toContain('server_name shop.test;')

    await runner.start('shop')
    expect(companion.take()).toEqual([])
    expect(routed).toEqual(new Map([['shop', null]]))
    expect(named).toEqual(new Set(['shop']))
    await runner.stop('shop')
    expect(companion.take()).toEqual(['proc.stop project:shop/nginx', 'proc.stop project:shop/php'])
    expect(states).toEqual(['starting', 'running', 'stopping', 'stopped'])
    expect(routed.size + named.size).toBe(0)
  })

  it('does not start without the builds or the folder (PRJ-31)', async () => {
    const p = await add('shop')
    make('linux', NO_BUILDS)
    await expect(runner.start('shop')).rejects.toMatchObject({ code: 'BUILD_MISSING', message: 'PHP 8.3 is not installed.' })
    expect(runner.status('shop')).toMatchObject({ state: 'stopped', problem: 'PHP 8.3 is not installed.' })
    runner.found('shop', 'build')
    expect(runner.status('shop').problem).toBeNull()
    await rm(p.root, { recursive: true })
    await expect(runner.start('shop')).rejects.toMatchObject({ code: 'FOLDER_MISSING' })
    // A download does not solve this.
    runner.found('shop', 'build')
    expect(runner.status('shop').problem).not.toBeNull()
    runner.found('shop', 'folder')
    expect(runner.status('shop').problem).toBeNull()
    expect(companion.running.size).toBe(0)
  })

  it('is degraded with a config that is not valid, until the config is correct (WEB-36)', async () => {
    await add('shop')
    companion.configError = 'unknown directive "x" in nginx.conf:3'
    await runner.start('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ ok: true }, { ok: false, detail: expect.stringContaining('nginx.conf:3') as string }] })
    companion.configError = null
    companion.take()
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.start project:shop/nginx'])
    expect(runner.status('shop').state).toBe('running')
  })

  it('is degraded while a part does not run, and recovers (PRJ-30)', async () => {
    await add('shop')
    companion.broken.add('project:shop/php')
    await runner.start('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ ok: false, ended: true, detail: 'Stopped with exit code 78. It does not start again by itself.' }, { ok: true }] })
    companion.broken.clear()
    await runner.start('shop')
    expect(runner.status('shop').state).toBe('running')

    companion.state('project:shop/nginx', 'backoff', { signal: 9 })
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ ok: true }, { detail: 'Stopped with signal 9.' }] })
    companion.state('project:shop/nginx', 'ready')
    expect(runner.status('shop').state).toBe('running')
    // A slow program is ready after the time limit.
    companion.state('project:shop/nginx', 'running', { detail: 'not ready after 10000 ms' })
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ ok: true }, { detail: 'not ready after 10000 ms' }] })
    companion.state('project:shop/nginx', 'ready')
    expect(runner.status('shop').state).toBe('running')
    companion.state('project:other/nginx', 'ready')
  })

  it('takes a new port when another program has the port', async () => {
    await add('shop')
    companion.busyPorts.add(20_000).add(20_001)
    await runner.start('shop')
    expect(core.projects.get('shop').server.port).toBe(20_002)
    expect(await readFile(join(dir, 'data/config/projects/shop/managed-server.conf'), 'utf8')).toContain('127.0.0.1:20002;')
  })

  it('applies new settings with the smallest restart (PHP-9)', async () => {
    await add('shop')
    await runner.apply('shop')
    expect(companion.take()).toEqual([])
    await runner.start('shop')
    companion.take()

    const change = async (patch: Parameters<typeof core.projects.update>[1]) => {
      await core.projects.update('shop', patch)
      await runner.apply('shop')
      expect(runner.status('shop')).toMatchObject({ state: 'running', problem: null })
      return companion.take().filter((c) => !c.startsWith('proc.run'))
    }
    expect(await change({ web: { directory_listing: true } })).toEqual(['proc.reload project:shop/nginx'])
    expect(await change({ php: { settings: { memory_limit: '1G' } } })).toEqual(['proc.stop project:shop/php', 'proc.start project:shop/php'])
    expect(await change({ web: { max_upload_mb: 200 } })).toEqual([
      'proc.stop project:shop/php', 'proc.start project:shop/php', 'proc.reload project:shop/nginx',
    ])
    expect(await change({ server: { port: 20_050 } })).toEqual(['proc.stop project:shop/nginx', 'proc.start project:shop/nginx'])
    expect(await change({ mode: 'static' })).toEqual(['proc.stop project:shop/php', 'proc.reload project:shop/nginx'])
    expect(await change({ name: 'New name' })).toEqual([])
  })

  it('shows that it applies settings, without an old problem', async () => {
    let apache = false
    make('linux', { ...builds, apache: () => (apache ? builds.apache() : null) })
    await add('shop')
    await runner.start('shop')
    await core.projects.update('shop', { server: { type: 'apache' } })
    await runner.apply('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'running', applying: false, problem: expect.stringContaining('Apache is not installed') as string })
    apache = true
    const seen: ProjectStatus[] = []
    runner.on('status', (s) => seen.push(s))
    await runner.apply('shop')
    expect(seen[0]).toMatchObject({ state: 'running', applying: true, problem: null })
    expect(seen.at(-1)).toMatchObject({ state: 'running', applying: false, problem: null })

    // A config error stays during the check, so it does not blink.
    companion.configError = 'bad'
    await core.projects.update('shop', { web: { cors: true } })
    await runner.apply('shop')
    seen.length = 0
    await runner.apply('shop')
    expect(seen.map((s) => s.config_error?.message)).toEqual(['bad', 'bad'])
  })

  it('keeps the old config when the new one is not valid (WEB-35)', async () => {
    await add('shop')
    await runner.start('shop')
    const file = join(dir, 'data/config/projects/shop/nginx.conf')
    const before = await readFile(file, 'utf8')
    companion.take()
    companion.configError = 'bad'
    await core.projects.update('shop', { web: { cors: true } })
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run nginx'])
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(runner.status('shop')).toMatchObject({ state: 'running', problem: expect.stringContaining('bad') as string })

    // The old port stays reserved, and the new one is free again.
    await core.projects.update('shop', { server: { port: 20_050 } })
    await runner.apply('shop')
    await add('one')
    await core.projects.update('one', { server: { port: 20_000 } })
    companion.configError = null
    await runner.start('one')
    expect(core.projects.get('one').server.port).not.toBe(20_000)
    await runner.apply('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'running', problem: null })
    expect(companion.running.get('project:shop/nginx')!.ready).toMatchObject({ tcp: '127.0.0.1:20050' })
  })

  it('does not start PHP with a syntax error in the php.ini of the user (PHP-5)', async () => {
    await add('shop')
    await runner.start('shop')
    const file = join(dir, 'data/config/projects/shop/user/php/php.ini')
    const text = await readFile(file, 'utf8')
    expect(text).toMatch(/^; Webstack creates this file/)
    companion.take()
    companion.phpOutput = `PHP:  syntax error, unexpected '(' in ${file} on line 9`
    await writeFile(file, 'x = (')
    await runner.apply('shop')
    const config_error = { message: "syntax error, unexpected '('", file, line: 9 }
    expect(runner.status('shop')).toMatchObject({ state: 'running', config_error })
    expect(companion.take()).toEqual(['proc.run php'])
    await runner.restart('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', config_error, parts: [{ ok: false, detail: expect.stringContaining('The PHP config') as string }, { ok: true }] })
    companion.phpOutput = ''
    companion.take()
    await writeFile(file, 'x = 1')
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run php', 'proc.start project:shop/php'])
    expect(runner.status('shop')).toMatchObject({ state: 'running', config_error: null })
    expect(await readFile(file, 'utf8')).toBe('x = 1')
  })

  it('says which extensions PHP does not load (PHP-12)', async () => {
    await add('shop')
    await core.projects.setCustomExtensions('shop', [{ id: 'a', file: 'a.so', type: 'php', line: '8.3', on: true }])
    companion.phpOutput = "Warning: PHP Startup: Unable to load dynamic library '/d/a.so' (tried: /d/a.so (no libz), /e//d/a.so.so (x)) in Unknown on line 0\n"
    await runner.start('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'running', problem: null, config_error: null, warning: 'a.so does not load: no libz' })
    companion.phpOutput = ''
    await core.projects.update('shop', { php: { line: '8.4' } })
    await runner.apply('shop')
    expect(runner.status('shop').warning).toBe('PHP 8.4 does not load a.so, because the file is for PHP 8.3.')
    await core.projects.setCustomExtensions('shop', [])
    await runner.restart('shop')
    expect(runner.status('shop').warning).toBeNull()
  })

  it('checks a config on request (WEB-37)', async () => {
    await add('shop')
    companion.configError = 'nginx: [emerg] bad in /x:1'
    expect(await runner.validate('shop')).toEqual({ message: 'bad', file: normalize('/x'), line: 1 })
    expect(runner.status('shop')).toMatchObject({ state: 'stopped', config_error: { line: 1 } })
    companion.configError = null
    expect(await runner.validate('shop')).toBeNull()
    await runner.start('shop')
    companion.take()
    expect(await runner.validate('shop')).toBeNull()
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.run php', 'proc.reload project:shop/nginx'])
    make('linux', NO_BUILDS)
    await expect(runner.validate('shop')).rejects.toMatchObject({ code: 'BUILD_MISSING' })
    await expect(runner.setManual('shop', true)).rejects.toMatchObject({ code: 'BUILD_MISSING' })
    expect(core.projects.get('shop').server.manual).toBe(false)
  })

  it('runs a pool of php-cgi workers on Windows', async () => {
    make('win32')
    await add('a')
    await core.projects.update('a', { php: { workers: 2 } })
    await add('b')
    await core.projects.update('b', { php: { workers: 1 } })
    companion.busyPorts.add(20_002)
    await runner.startAll()
    const ports = [...companion.running.values()].filter((s) => s.argv.includes('-b')).map((s) => s.argv[s.argv.indexOf('-b') + 1])
    expect(new Set(ports).size).toBe(3)
    expect(ports).not.toContain('127.0.0.1:20002')
    expect(companion.running.get('project:a/php-1')).toMatchObject({ restart: { policy: 'always' }, stop: { method: 'terminate' } })
    const nginx = companion.running.get('project:a/nginx')!
    expect(nginx.stop.argv!.slice(-2)).toEqual(['-s', 'stop'])
    // It has the exit code 0 after a signal of a different program.
    expect(nginx.restart).toMatchObject({ policy: 'always' })
    expect(nginx.reload!.argv!.slice(-2)).toEqual(['-s', 'reload'])

    companion.take()
    await core.projects.update('a', { php: { workers: 3 } })
    await runner.apply('a')
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.run php', 'proc.start project:a/php-3', 'proc.reload project:a/nginx'])
    await core.projects.update('a', { php: { workers: 1 } })
    await runner.apply('a')
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.stop project:a/php-2', 'proc.stop project:a/php-3', 'proc.reload project:a/nginx'])
    await runner.stopAll()
    expect(companion.running.size).toBe(0)
  })

  it('explains a slow start on Windows, but not the wait for a process of the user', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (const platform of ['win32', 'linux'] as const) {
        make(platform)
        await add(platform)
        const nginx = `project:${platform}/nginx`
        companion.slow.add(nginx)
        const start = runner.start(platform)
        await vi.waitFor(() => expect(companion.running.has(nginx)).toBe(true))
        expect(runner.status(platform).slow).toBe(false)
        vi.advanceTimersByTime(10_000)
        expect(runner.status(platform)).toMatchObject({ state: 'starting', slow: platform === 'win32' })
        companion.state(nginx, 'ready')
        await start
        vi.advanceTimersByTime(20_000)
        expect(runner.status(platform)).toMatchObject({ state: 'running', slow: false })
        await runner.stop(platform)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a project in a network folder on Windows', async () => {
    make('win32')
    const project = await add('shop', { commands: [{ id: 'queue', name: 'Queue', kind: 'process', cmd: 'x' }] })
    project.root = '\\\\server\\share'
    await expect(runner.start('shop')).rejects.toThrow(/is a network folder/)
    expect(runner.status('shop')).toMatchObject({ state: 'stopped', problem: expect.stringContaining('is a network folder') })
    await expect(runner.commands.start('shop', 'queue')).rejects.toThrow(/is a network folder/)
    expect(companion.running.size).toBe(0)
  })

  it('switches a running project to Apache (WEB-24)', async () => {
    await add('shop')
    await runner.start('shop')
    companion.take()
    await core.projects.update('shop', { server: { type: 'apache' } })
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run httpd', 'proc.stop project:shop/nginx', 'proc.start project:shop/apache'])
    const user = join(dir, 'data/config/projects/shop/user')
    expect(watched).toEqual([join(user, 'apache'), join(user, 'php')])
    expect(runner.status('shop')).toMatchObject({ state: 'running', parts: [{ name: 'PHP' }, { name: 'Apache' }] })
    expect(companion.running.get('project:shop/apache')).toMatchObject({ reload: { method: 'signal', signal: 'USR1' } })
    await core.projects.update('shop', { web: { cors: true } })
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run httpd', 'proc.reload project:shop/apache'])
    await runner.stop('shop')
    expect(watched).toEqual([])
  })

  it('switches a running project from Apache to nginx on Windows (WEB-24, WEB-35)', async () => {
    make('win32')
    await add('shop', { server: 'apache' })
    await runner.start('shop')
    companion.take()
    // nginx also opens the port in its check, and Apache still has it.
    const denied = 'nginx: [emerg] bind() to 127.0.0.1:20000 failed (10013: access denied)'
    companion.configError = `nginx: [emerg] unknown directive "x" in /x:1\n${denied}`
    await core.projects.update('shop', { server: { type: 'nginx' } })
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run nginx'])
    expect(runner.status('shop')).toMatchObject({ state: 'running', config_error: { line: 1 }, parts: expect.arrayContaining([{ id: 'project:shop/apache', name: 'Apache', ok: true, detail: null }]) as unknown })
    companion.configError = denied
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run nginx', 'proc.stop project:shop/apache', 'proc.start project:shop/nginx'])
    expect(runner.status('shop')).toMatchObject({ state: 'running', config_error: null, problem: null })
  })

  it('gives Apache a port for HTTPS requests, and loads a new certificate', async () => {
    await add('shop', { server: 'apache', https: 'both' })
    const dir = core.data.projectCerts('shop')
    await mkdir(dir, { recursive: true })
    for (const f of ['cert.pem', 'key.pem']) await writeFile(join(dir, f), '1')
    await runner.start('shop')
    const port = routed.get('shop')!
    expect(port).toBeGreaterThan(20_000)
    companion.take()
    await runner.apply('shop')
    expect(companion.take()).toEqual([])
    await writeFile(join(dir, 'cert.pem'), '2')
    await runner.apply('shop')
    expect(companion.take()).toEqual(['proc.run httpd', 'proc.reload project:shop/apache'])
    expect(routed.get('shop')).toBe(port)
    await core.projects.update('shop', { https: 'off' })
    await runner.apply('shop')
    expect(routed.get('shop')).toBeNull()
  })

  it('controls Apache on Windows with named events', async () => {
    make('win32')
    await add('shop', { server: 'apache' })
    await runner.start('shop')
    expect(companion.running.get('project:shop/apache')).toMatchObject({
      stop: { method: 'event', event: 'ap{pid}_shutdown' }, reload: { method: 'event', event: 'ap{pid}_restart' },
    })
  })

  it('knows that nothing runs after the companion stops', async () => {
    await add('shop')
    await runner.start('shop')
    companion.running.clear()
    companion.emit('exit')
    expect(runner.status('shop')).toMatchObject({ state: 'stopped', parts: [], problem: expect.any(String) as string })
    await runner.start('shop')
    expect(runner.status('shop')).toMatchObject({ state: 'running', problem: null })
  })

  it('stops a project before it removes it (PRJ-51)', async () => {
    const p = await add('shop')
    await runner.start('shop')
    await runner.remove('shop')
    expect(companion.running.size).toBe(0)
    expect(core.projects.all()).toEqual([])
    await expect(readFile(join(dir, 'data/config/projects/shop/nginx.conf'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(realpath(p.root)).resolves.toBe(p.root)
  })
})

describe('run files', () => {
  it('uses a short socket path', () => {
    const at = (run: string) => socketPath({ run, name: 'fpm-shop', env: { XDG_RUNTIME_DIR: '/run/user/1' }, uid: 1 })
    expect(at('/data/run')).toBe(join('/data/run', 'fpm-shop.sock'))
    const a = at(`/${'a'.repeat(120)}`)
    expect(a.startsWith(join('/run/user/1/webstack-1/'))).toBe(true)
    expect(a).not.toBe(at(`/${'b'.repeat(120)}`))
  })

  it.skipIf(process.platform === 'win32')('refuses a temporary folder that is not private', async () => {
    const socket = join(dir, 'tmp/x.sock')
    const uid = process.getuid!()
    await socketFolder(socket, '/data/run', uid)
    await chmod(join(dir, 'tmp'), 0o777)
    await expect(socketFolder(socket, '/data/run', uid)).rejects.toThrow('not private')
    await expect(socketFolder(join(dir, 'tmp/y.sock'), '/data/run', uid + 1)).rejects.toThrow('not private')
  })

  it('rotates a log and reads its last line', async () => {
    const file = join(dir, 'x.log')
    for (const text of ['one\n', 'two\n', 'three\n', 'four\n']) {
      await writeFile(file, text)
      await rotate(file, { max_bytes: 4, keep: 2 })
    }
    expect([await readFile(`${file}.1`, 'utf8'), await readFile(`${file}.2`, 'utf8')]).toEqual(['four\n', 'three\n'])
    await writeFile(file, 'a\nb \n\n')
    expect(lastLine(file)).toBe('b')
    expect(lastLine(join(dir, 'none'))).toBeNull()

    // Only a line that can be the reason.
    const spec = { log: { file } } as ProcStart
    const why = (end: { signal?: number; exit_code?: number }) => whyStopped({ id: 'x', state: 'exited', ...end } as ProcStateEvent, spec)
    expect([why({ exit_code: 1 }), why({ signal: 11 }), why({ signal: 9 })]).toEqual(['Stopped with exit code 1. b', 'Stopped with signal 11. b', 'Stopped with signal 9.'])
    expect(why({ exit_code: -1073741515 })).toMatch(/^A library of Windows .* Visual C\+\+ runtime/)
    await writeFile(file, "[Server] mysqld: ready for connections. Version: '9.7.4'\n")
    expect(why({ exit_code: 1 })).toBe('Stopped with exit code 1.')
    const check = "4 [Warning] Aborted connection 4 to db: 'unconnected' user: 'unauthenticated' host: 'localhost' (This connection closed normally without authentication)\n"
    await writeFile(file, `mariadbd: ready for connections.\nVersion: '11.8.4'  socket: ''  port: 3307\n${check}`)
    expect(why({ exit_code: 1 })).toBe('Stopped with exit code 1.')
    await writeFile(file, `[ERROR] The disk is full\n${check}`)
    expect(why({ exit_code: 1 })).toBe('Stopped with exit code 1. [ERROR] The disk is full')
  })

  it('finds the line that says why a server does not start', () => {
    const mysql = ['[System] [MY-010116] [Server] mysqld (mysqld 8.4.6) starting as process 9', "2026-12-24T09:50:12.123Z 0 [ERROR] [MY-000067] [Server] unknown variable 'x=1'.", '2026-12-24T09:50:12.124Z 0 [ERROR] [MY-010119] [Server] Aborting', '2026-12-24T09:50:13Z 0 [System] [MY-015016] [Server] MySQL Server - end.']
    expect(reason(mysql.join('\n'))).toBe("[ERROR] [MY-000067] [Server] unknown variable 'x=1'.")
    expect(reason("2026-12-24 9:50:12 0 [ERROR] /b/mariadbd: unknown variable 'x=1'\r\n2026-12-24 9:50:12 0 [ERROR] Aborting\r\n")).toBe("[ERROR] /b/mariadbd: unknown variable 'x=1'")
    const setting = 'unrecognized configuration parameter "x" in file "/d/user.conf" line 1'
    expect(reason(`2026-12-24 09:50:12.1 UTC [7] LOG:  ${setting}\n2026-12-24 09:50:12.1 UTC [7] FATAL:  configuration file "/d/user.conf" contains errors`)).toBe(`LOG:  ${setting}`)
    expect(reason("*** FATAL CONFIG FILE ERROR (Version 8.1.4) ***\nReading the configuration file, at line 12\n>>> 'x 1'\nBad directive or wrong number of arguments\n")).toBe("Reading the configuration file, at line 12 >>> 'x 1' Bad directive or wrong number of arguments")
    const redis = '5732:M 24 Dec 2026 13:01:02.123 #'
    expect(reason(`${redis} Unresolved Configuration(s) Detected:\n${redis} >>> 'x = 5'\n${redis} >>> 'x = 5'\n${redis} Module Configuration detected without loadmodule directive or no ApplyConfig call: aborting\n`)).toBe("Unknown settings: 'x = 5'")
    // The error of an earlier run is not the reason.
    expect(reason(`[ERROR] The disk is full\nmysqld: ready for connections.\nother`)).toBeNull()
  })

  it('shows a blocked mail in the status until the user reads it', async () => {
    await add('shop')
    const blocked = noMail(core)
    const mark = blocked.target('shop').mark
    await mkdir(join(mark, '..'), { recursive: true })
    await writeFile(mark, 'of the last run')
    make('linux', builds, blocked)
    await blocked.listen()
    const isBlocked = () => runner.status('shop').mail_blocked
    expect([isBlocked(), existsSync(mark)]).toEqual([false, false])
    const told: unknown[] = []
    runner.on('status', (s) => told.push(s.mail_blocked))
    for (let n = 1; n <= 2; n++) {
      // macOS can lose a change that comes just after the start of a watch.
      await vi.waitFor(async () => {
        if (!isBlocked()) await writeFile(mark, '')
        expect(isBlocked()).toBe(true)
      }, { timeout: 4500, interval: 500 })
      await blocked.clear('shop')
      expect([isBlocked(), existsSync(mark)]).toEqual([false, false])
    }
    expect(told).toEqual([true, false, true, false])
    blocked.close()
  })

  it('keeps PHP on macOS away from Kerberos and MIB files', async () => {
    make('darwin')
    await add('shop')
    await runner.start('shop')
    expect(companion.running.get('project:shop/php')!.env).toMatchObject({ PATH: '/bin', PGGSSENCMODE: 'disable', MIBS: '' })
  })

  it('passes only known variables', () => {
    expect(baseEnv({ PATH: 'p', HOME: 'h', TOKEN: 't', SystemRoot: 's' }, 'linux')).toEqual({ PATH: 'p', HOME: 'h' })
    expect(baseEnv({ PATH: 'p', HOME: 'h', TOKEN: 't', SystemRoot: 's' }, 'win32')).toEqual({ PATH: 'p', SystemRoot: 's' })
  })
})
