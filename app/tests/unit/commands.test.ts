import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, ProjectPatch } from '@shared/project'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { CommandStatus } from '@shared/status'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { LogReader } from '../../src/main/logs/reader'
import { Commands } from '../../src/main/runtime/commands'
import { serverCommand } from '../../src/main/projects/scripts'
import { baseEnv, commandProxy, proxyEnv } from '../../src/main/runtime/env'
import { Environments } from '../../src/main/runtime/environment'
import { ProjectRunner } from '../../src/main/runtime/runner'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion, NO_CLIENTS, NO_SERVICES, noMail } from '../helpers/companion'
import { COMPANION, FPM, realBuilds } from '../helpers/programs'

let dir: string
let core: Core

const command = (id: string, cmd: string, more: Partial<Project['commands'][number]> = {}): Project['commands'][number] => ({
  id, name: id, kind: 'process', cmd, cwd: '', env: [], autostart: true, restart: { policy: 'on-failure', max_retries: 5 }, stop_timeout_s: 10, serves_http: null, ...more,
})
const update = async (patch: ProjectPatch): Promise<void> => void (await core.projects.update('shop', patch))
const servers: Builds = {
  ...NO_BUILDS,
  nginx: () => ({ path: '/b/nginx', version: '1.30.0', exe: '/b/nginx/nginx' }),
  caddy: () => ({ path: '/b/caddy', version: '2.11.9', exe: '/b/caddy/caddy' }),
}
const routes = {
  ports: () => ({ http: 80, https: 8443 }), startProject: () => Promise.resolve(), addProject: () => Promise.resolve(), removeProject: () => Promise.resolve(), sync: () => Promise.resolve(),
}
const hosts = { addProject: () => Promise.resolve(), removeProject: () => Promise.resolve() }
const trust = () => Promise.resolve({ cafile: '/ca/php-ca.pem', env: { NODE_EXTRA_CA_CERTS: '/ca/root.pem' } })

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws cmd-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  const root = join(dir, 'shop')
  await mkdir(join(root, 'web'), { recursive: true })
  await core.projects.create({ name: 'Shop', root, mode: 'static' })
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('commands with a companion that starts nothing', () => {
  let companion: FakeCompanion
  let runner: ProjectRunner
  const make = (platform: NodeJS.Platform, builds = servers, env: NodeJS.ProcessEnv = { PATH: '/bin', SECRET: 'x' }): void => {
    companion = new FakeCompanion()
    runner = new ProjectRunner({ ...core, services: NO_SERVICES, blockedMail: noMail(core), companion, builds, platform, env, routes, hosts, trust, watch: () => () => undefined, accepts: () => Promise.resolve(true) })
  }
  const status = (id: string): CommandStatus => runner.status('shop').commands.find((c) => c.id === id)!
  const spec = (id: string): ProcStart => companion.running.get(`project:shop/command:${id}`)!
  beforeEach(() => make('linux'))
  // The results of the last runs are on the disk after that.
  afterEach(() => runner.commands.remove('shop'))

  it('finds the DLL files of a custom PHP extension on Windows (PHP-12)', async () => {
    const php = { path: '/b/php', version: '8.3.9', php: '/b/php/php.exe', fpm: null, cgi: '/b/php/php-cgi.exe', extDir: '/b/php/ext', extensions: [] }
    make('win32', { ...servers, php: () => php })
    await update({ php: { line: '8.3', workers: 1 }, commands: [command('cli', 'php index.php')] })
    await core.projects.setCustomExtensions('shop', [{ id: 'imagick', file: 'php_imagick.dll', type: 'php', line: '8.3', on: true }])
    await runner.commands.start('shop', 'cli')
    const config = join(dir, 'data/config/projects/shop')
    expect(spec('cli').env!['PATH']).toBe([join(config, 'bin'), '/b/php', join(config, 'extensions/imagick'), '/bin'].join(delimiter))
  })

  it('gives a command the tools and the variables of the project (PROC-4, PROC-12)', async () => {
    const php = { path: '/b/php', version: '8.3.9', php: '/b/php/bin/php', fpm: null, cgi: null, extDir: '/b/php/ext', extensions: [] }
    const pnpm = { path: '/b/pnpm', line: '11', version: '11.2.0', commands: [{ name: 'pnpm', file: '/b/pnpm/pnpm.cjs', with: 'node' as const, args: [] }] }
    make('linux', { ...servers, php: () => php, node: () => ({ path: '/b/node', version: '24.0.0', exe: '/b/node/bin/node' }), tool: (id) => (id === 'pnpm' ? pnpm : null) })
    await update({
      php: { line: '8.3', workers: 2 }, node: { line: '24' },
      env: [{ name: 'APP_ENV', value: 'local', secret: false }, { name: 'WEBSTACK_URL', value: 'x', secret: false }],
      commands: [command('vite', 'pnpm run dev', { cwd: 'web', env: [{ name: 'APP_ENV', value: 'dev', secret: true }] })],
    })
    await runner.commands.start('shop', 'vite')
    const config = join(dir, 'data/config/projects/shop')
    const s = spec('vite')
    expect(s).toMatchObject({ argv: [], shell: 'pnpm run dev', open_stdin: true, cwd: join(dir, 'shop', 'web'), env_clear: true, stop: { method: 'signal', signal: 'TERM', timeout_ms: 10_000 } })
    expect(s.env).toEqual({
      PATH: [join(config, 'bin'), '/b/php/bin', '/b/node/bin', join(dir, 'data/npm/bin'), '/bin'].join(delimiter),
      FORCE_COLOR: '1', CLICOLOR_FORCE: '1', NODE_EXTRA_CA_CERTS: '/ca/root.pem', APP_ENV: 'dev', PHPRC: config, PHP_INI_SCAN_DIR: join(config, 'user', 'php'),
      WEBSTACK_PROJECT_ID: 'shop', WEBSTACK_HOSTNAME: 'shop.test', WEBSTACK_URL: 'https://shop.test:8443/',
    })
    expect(await readFile(join(config, 'php-cli.ini'), 'utf8')).toContain('max_execution_time = 0')
    expect(await readFile(join(config, 'bin', 'composer'), 'utf8')).toContain('Composer is not installed')
  })

  it('gives commands the proxy of the system, but not the servers', async () => {
    const system = { PATH: '/bin', https_proxy: 'http://proxy:1', HTTP_PROXY: 'http://proxy:2', NO_PROXY: 'corp.test, localhost' }
    make('linux', servers, system)
    await update({ commands: [command('vite', 'x', { serves_http: { port: 4000, fixed: true, timeout_s: 60, hostname: 'vite.shop.test' } }), command('own', 'x', { env: [{ name: 'https_proxy', value: 'http://own', secret: false }] })] })
    await runner.start('shop')
    await vi.waitFor(() => expect([spec('vite'), spec('own')]).not.toContain(undefined))
    const none = 'corp.test,localhost,127.0.0.1,::1,shop.test,vite.shop.test'
    expect(spec('vite').env).toMatchObject({ HTTPS_PROXY: 'http://proxy:1', https_proxy: 'http://proxy:1', HTTP_PROXY: 'http://proxy:2', http_proxy: 'http://proxy:2', NO_PROXY: none, no_proxy: none })
    expect(spec('own').env).toMatchObject({ https_proxy: 'http://own', http_proxy: 'http://proxy:2' })
    expect(spec('own').env).not.toHaveProperty('HTTPS_PROXY')
    expect(Object.keys(companion.running.get('project:shop/nginx')!.env!).filter((k) => /proxy/i.test(k))).toEqual([])
  })

  it('gives a script the arguments that its server needs', async () => {
    const root = join(dir, 'shop')
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', start: 'next dev', all: 'concurrently "vite" "tsc -w"' } }))
    const line = (cmd: string): Promise<string> => serverCommand(cmd, root)
    const vite = '--port {port} --strictPort'
    expect(await Promise.all(['pnpm run dev', 'yarn dev', 'npm run dev', 'npm start'].map(line))).toEqual([`pnpm run dev ${vite}`, `yarn dev ${vite}`, `npm run dev -- ${vite}`, 'npm start -- -H {hostname}'])
    const same = ['npm dev', 'pnpm run dev --port 3000', 'pnpm run all', 'pnpm run none', 'node server.js']
    expect(await Promise.all(same.map(line))).toEqual(same)
    expect(await serverCommand('pnpm run dev', join(root, 'web'))).toBe('pnpm run dev')

    await update({ commands: [command('vite', 'pnpm run dev', { serves_http: { port: 4000, fixed: true, timeout_s: 60, hostname: null } }), command('watch', 'pnpm run dev')] })
    await runner.start('shop')
    await vi.waitFor(() => expect(status('watch').state).toBe('running'))
    expect([spec('vite').shell, spec('watch').shell]).toEqual(['pnpm run dev --port 4000 --strictPort', 'pnpm run dev'])
  })

  it('reads the proxy variables', () => {
    expect(proxyEnv({ NO_PROXY: 'a', HTTP_PROXY: '' })).toEqual({})
    expect(commandProxy({}, ['shop.test'], [], 'linux')).toEqual({})
    expect(commandProxy({ ALL_PROXY: 'p', NO_PROXY: '*' }, ['shop.test'], [], 'win32')).toEqual({ ALL_PROXY: 'p', NO_PROXY: '*' })
  })

  it('starts the processes with the project, and stops them with it (PRJ-31, PRJ-33)', async () => {
    await update({ commands: [command('vite', 'x'), command('queue', 'x', { autostart: false }), command('migrate', 'x', { kind: 'task' })] })
    await runner.start('shop')
    await vi.waitFor(() => expect(status('vite').state).toBe('running'))
    expect(runner.status('shop')).toMatchObject({ state: 'running', parts: [{ name: 'nginx' }, { name: 'vite', ok: true }] })
    await runner.commands.start('shop', 'queue')
    await runner.commands.start('shop', 'migrate')
    expect([...companion.running.keys()].filter((k) => k.includes('command'))).toEqual(['vite', 'queue', 'migrate'].map((c) => `project:shop/command:${c}`))
    companion.take()
    await runner.stop('shop')
    expect(companion.take()).toEqual(['proc.stop project:shop/nginx', 'proc.stop project:shop/command:vite', 'proc.stop project:shop/command:queue'])
    expect(status('migrate').state).toBe('running')
    await runner.commands.stop('shop', 'migrate')
    expect(status('migrate')).toMatchObject({ state: 'stopped', exit_code: null })
  })

  it('allows the install scripts that pnpm blocked, if the user agrees', async () => {
    await update({ commands: [command('install', 'pnpm install', { kind: 'task' })] })
    await runner.commands.start('shop', 'install')
    const log = spec('install').log!.file
    await mkdir(dirname(log), { recursive: true })
    await writeFile(log, 'Error: \u001b[31mERR_PNPM_IGNORED_BUILDS\u001b[0m\n\n\u001b[31m  ╰─▶ \u001b[0mIgnored build scripts: esbuild@0.28.2, @parcel/watcher@2.3.0, x&y@1\n  help: Run "pnpm approve-builds"\n')
    companion.state('project:shop/command:install', 'exited', { exit_code: 1 })
    expect(status('install')).toMatchObject({ state: 'failed', blocked: ['esbuild', '@parcel/watcher'], detail: 'pnpm blocked the install scripts of esbuild, @parcel/watcher.' })
    companion.running.delete('project:shop/command:install')
    await runner.commands.start('shop', 'install', true)
    expect(spec('install').shell).toBe('pnpm approve-builds esbuild @parcel/watcher && pnpm install')
    expect(status('install').blocked).toBeUndefined()
  })

  it('is degraded while a process does not run, but not when a task fails (PROC-9)', async () => {
    await update({ commands: [command('vite', 'x'), command('test', 'x', { kind: 'task' })] })
    await runner.start('shop')
    await vi.waitFor(() => expect(status('vite').state).toBe('running'))
    const vite = 'project:shop/command:vite'
    companion.state(vite, 'backoff', { exit_code: 1 })
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ ok: true }, { name: 'vite', ok: false, detail: 'Stopped with exit code 1. It starts again.' }] })
    companion.state(vite, 'ready')
    expect(runner.status('shop').state).toBe('running')
    companion.state(vite, 'failed', { exit_code: 1 })
    expect(runner.status('shop').state).toBe('degraded')
    await runner.stop('shop')
    expect(status('vite')).toMatchObject({ state: 'failed', exit_code: 1 })
    expect(runner.status('shop')).toMatchObject({ state: 'stopped', parts: [] })
    companion.running.delete(vite)

    companion.broken.add('project:shop/command:test')
    await runner.start('shop')
    await runner.commands.start('shop', 'test')
    await vi.waitFor(() => expect(status('test')).toMatchObject({ state: 'failed', exit_code: 78 }))
    expect(runner.status('shop').state).toBe('running')
  })

  it('shows a restart until the process works again', async () => {
    await update({ commands: [command('vite', 'x')] })
    await runner.start('shop')
    await vi.waitFor(() => expect(status('vite').state).toBe('running'))
    const vite = 'project:shop/command:vite'
    vi.useFakeTimers()
    try {
      const restart = (exit_code: number): void => {
        companion.state(vite, 'backoff', { exit_code })
        companion.state(vite, 'starting')
        companion.state(vite, 'running')
      }
      restart(1)
      vi.advanceTimersByTime(4000)
      expect(status('vite')).toMatchObject({ state: 'restarting', detail: 'Stopped with exit code 1. It starts again.' })
      expect(runner.status('shop').state).toBe('degraded')
      restart(1)
      const started = Date.now()
      vi.advanceTimersByTime(4000)
      expect(status('vite').state).toBe('restarting')
      vi.advanceTimersByTime(1000)
      expect(status('vite')).toMatchObject({ state: 'running', started, exit_code: null, detail: null })
      expect(runner.status('shop').state).toBe('running')
      // A worker that ends without an error after its work is not a problem.
      vi.advanceTimersByTime(60_000)
      restart(0)
      expect(status('vite').state).toBe('running')
      restart(0)
      expect(status('vite').state).toBe('restarting')
      // It does not answer on its port.
      companion.state(vite, 'running', { detail: 'not ready after 60 s' })
      expect(status('vite')).toMatchObject({ state: 'running', detail: 'not ready after 60 s' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a command if its program is not installed', async () => {
    await update({ node: { line: '24', pm: 'pnpm' }, commands: [command('vite', 'pnpm run dev'), command('test', 'CI=1 npx vitest', { kind: 'task' }), command('make', 'make', { kind: 'task' })] })
    const detail = 'Node 24 was not installed, so the command did not start.'
    await expect(runner.commands.start('shop', 'test')).rejects.toMatchObject({ code: 'BUILD_MISSING', message: detail })
    expect(status('test')).toMatchObject({ state: 'failed', exit_code: null, detail })
    await expect(runner.commands.start('shop', 'vite')).rejects.toThrow('pnpm was not installed')
    await runner.commands.start('shop', 'make')
    expect([...companion.running.keys()]).toEqual(['project:shop/command:make'])
  })

  it('says that the project has no Node', async () => {
    const task = 'project:shop/command:build'
    await update({ commands: [command('build', 'npm run build', { kind: 'task' })] })
    const end = async (platform: NodeJS.Platform, output: string, exit_code: number, PATH = join(dir, 'no')): Promise<string | null> => {
      make(platform, servers, { PATH })
      await runner.commands.start('shop', 'build')
      const { file } = spec('build').log!
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, output)
      companion.running.delete(task)
      companion.state(task, 'exited', { exit_code })
      return status('build').detail
    }
    const hint = 'The command needs "npm", but the project has no Node version. To add one, open Settings > Node.'
    expect(await end('linux', 'sh: 1: npm: not found\n', 127)).toBe(hint)
    expect(await end('win32', '\'"npm"\' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n', 1)).toBe(hint)
    expect(await end('linux', 'sh: 1: make: not found\n', 127)).toBe('Stopped with exit code 127. sh: 1: make: not found')
    expect(await end('linux', 'npm error code 1\n', 1)).toBe('Stopped with exit code 1. npm error code 1')
    // The system has a Node.
    await writeFile(join(dir, 'npm.cmd'), '')
    expect(await end('win32', '"npm" failed\r\n', 1, dir)).toBe('Stopped with exit code 1. "npm" failed')
  })

  it('runs a task and waits for its end', async () => {
    await update({ commands: [command('install', 'x', { kind: 'task' })] })
    const install = 'project:shop/command:install'
    for (const [code, ok] of [[0, true], [1, false]] as const) {
      const run = runner.commands.run('shop', 'install')
      await vi.waitFor(() => expect(status('install').state).toBe('running'))
      companion.running.delete(install)
      companion.state(install, 'exited', { exit_code: code })
      await expect(run).resolves.toBe(ok)
    }
    const run = runner.commands.run('shop', 'install')
    await vi.waitFor(() => expect(status('install').state).toBe('running'))
    await runner.commands.stop('shop', 'install')
    await expect(run).resolves.toBe(false)
    await expect(runner.commands.run('shop', 'other')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  const web = (port: number, fixed = false) => ({ kind: 'process' as const, serves_http: { port, fixed, timeout_s: 60, hostname: null as string | null } })

  it('waits for the process in Proxy mode (PRJ-32)', async () => {
    await update({ mode: 'proxy', commands: [command('next', 'next dev -p {port} -H {hostname}', { ...web(0), autostart: false }), command('queue', 'x')] })
    const next = 'project:shop/command:next'
    companion.slow.add(next)
    const started = runner.start('shop')
    await vi.waitFor(() => expect(companion.running.has(next)).toBe(true))
    const { port } = core.projects.get('shop').commands[0]!.serves_http!
    expect(spec('next')).toMatchObject({ shell: `next dev -p ${port} -H shop.test`, ready: { tcp: `localhost:${port}`, timeout_ms: 60_000 }, env: { PORT: String(port), NUXT_HOST: 'shop.test', __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: '.shop.test' } })
    expect(spec('queue').env).not.toHaveProperty('PORT')
    expect(runner.status('shop')).toMatchObject({ state: 'starting', parts: [{ name: 'next', ok: false }, { name: 'queue', ok: true }] })
    // The same start.
    void runner.start('shop')
    companion.state(next, 'ready')
    await started
    expect(runner.status('shop').state).toBe('running')
    expect(companion.take().filter((c) => c.startsWith('proc.start')).at(-1)).toBe('proc.start project:shop/nginx')
    await runner.commands.stop('shop', 'next')
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ name: 'nginx' }, { name: 'next', ok: false, detail: 'Stopped' }, { name: 'queue' }] })
    // It starts with the project, but a change of the settings does not start it again.
    await runner.apply('shop')
    expect(status('next').state).toBe('stopped')
    await runner.stop('shop')
    expect([...companion.running.keys()]).toEqual([])
  })

  it('tells the router about a process on ::1 that gets ready during the start', async () => {
    const vite = 'project:shop/command:vite'
    let known: ReadonlySet<string> = new Set()
    const seen: string[] = []
    runner = new ProjectRunner({
      ...core, services: NO_SERVICES, blockedMail: noMail(core), companion, builds: servers, platform: 'linux', env: { PATH: '/bin' }, hosts, trust, watch: () => () => undefined,
      accepts: (host) => Promise.resolve(host === '::1'),
      routes: {
        ...routes,
        addProject: async (_id: string, _tls: number | null, ipv6: ReadonlySet<string>) => {
          known = ipv6
          companion.state(vite, 'ready')
          await runner.commands.settled('shop', 'vite')
          expect(seen).toContain('vite')
        },
        sync: () => Promise.resolve(void seen.push(...known)),
      },
    })
    companion.slow.add(vite)
    await update({ commands: [command('vite', 'x', { ...web(0), serves_http: { ...web(0).serves_http, hostname: 'vite.shop.test' } })] })
    await runner.start('shop')
    expect(status('vite').state).toBe('running')
  })

  it('gives a process with a hostname its URL', async () => {
    for (const [hostname, allowed] of [['vite.shop.test', '.shop.test'], ['other.test', '.other.test']] as const) {
      await update({ commands: [command('vite', 'x {hostname}', { ...web(0), serves_http: { ...web(0).serves_http, hostname } })] })
      await runner.commands.start('shop', 'vite')
      expect(spec('vite')).toMatchObject({ shell: `x ${hostname}`, env: { WEBSTACK_DEV_URL: `https://${hostname}:8443`, NUXT_HOST: hostname, __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: allowed } })
      await runner.commands.stop('shop', 'vite')
    }
  })

  it('is degraded while the process does not listen, and stays up', async () => {
    await update({ mode: 'proxy', commands: [command('next', 'x', web(0))] })
    const next = 'project:shop/command:next'
    companion.slow.add(next)
    const started = runner.start('shop')
    await vi.waitFor(() => expect(companion.running.has(next)).toBe(true))
    companion.state(next, 'running', { detail: 'not ready after 60 s' })
    await started
    expect(runner.status('shop')).toMatchObject({ state: 'degraded', parts: [{ name: 'nginx', ok: true }, { ok: false, detail: expect.stringContaining('does not answer on port 20001') as string }] })
    companion.state(next, 'ready')
    await vi.waitFor(() => expect(runner.status('shop').state).toBe('running'))
  })

  it('stops a project that waits for its process', async () => {
    await update({ mode: 'proxy', commands: [command('next', 'x', web(0))] })
    companion.slow.add('project:shop/command:next')
    const started = runner.start('shop')
    await vi.waitFor(() => expect(companion.running.size).toBe(1))
    await runner.stop('shop')
    await started
    expect(runner.status('shop').state).toBe('stopped')
    expect(companion.running.size).toBe(0)
    await update({ commands: [] })
    await expect(runner.start('shop')).rejects.toThrow('needs a process that serves HTTP')
  })

  it('changes a port that is in use, but not a port of the user (PRJ-35)', async () => {
    await update({ mode: 'proxy', commands: [command('next', 'x', web(0)), command('api', 'x', web(3000, true))] })
    const { port } = core.projects.get('shop').commands[0]!.serves_http!
    companion.busyPorts.add(port).add(3000)
    await runner.start('shop')
    const now = core.projects.get('shop').commands[0]!.serves_http!.port
    expect(now).not.toBe(port)
    expect(spec('next').env['PORT']).toBe(String(now))
    expect(await readFile(join(dir, 'data/config/projects/shop/managed-http.conf'), 'utf8')).toContain(`127.0.0.1:${now} `)
    expect(runner.status('shop').state).toBe('degraded')
    expect(status('api')).toMatchObject({ state: 'failed', detail: 'The port 3000 of "api" is in use by "httpd" (process 7). The process starts when the port is free.' })
    expect(runner.status('shop').parts.find((p) => p.name === 'api')).toMatchObject({ ok: false, ended: true })
  })

  it('starts a process when its port is free again, if the project still runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await update({ commands: [command('api', 'x', web(3000, true)), command('b', 'x', web(3001, true))] })
      companion.busyPorts.add(3000).add(3001)
      await runner.start('shop')
      await vi.waitFor(() => expect([status('api').state, status('b').state]).toEqual(['failed', 'failed']))
      companion.busyPorts.delete(3000)
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(status('api').state).toBe('running'))
      expect(runner.status('shop').state).toBe('degraded')

      await runner.stop('shop')
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(companion.running.size).toBe(0)

      // The user changes the port instead.
      companion.busyPorts.add(3000)
      await runner.start('shop')
      await vi.waitFor(() => expect(status('api').state).toBe('failed'))
      await update({ commands: [command('api', 'x', web(3005, true))] })
      await runner.apply('shop')
      await vi.waitFor(() => expect(status('api').state).toBe('running'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the new port of a process also for a proxy route', async () => {
    await update({ commands: [command('api', 'x', { ...web(0), autostart: false })], web: { proxy_routes: [{ path: '/api', command: 'api' }] } })
    await runner.start('shop')
    companion.busyPorts.add(core.projects.get('shop').commands[0]!.serves_http!.port)
    await runner.commands.start('shop', 'api')
    const { port } = core.projects.get('shop').commands[0]!.serves_http!
    const file = join(dir, 'data/config/projects/shop/managed-http.conf')
    await vi.waitFor(async () => expect(await readFile(file, 'utf8')).toContain(`127.0.0.1:${port} `))
  })

  it('says why a command cannot start', async () => {
    await update({ commands: [command('vite', 'x', { cwd: 'missing' })] })
    await expect(runner.commands.start('shop', 'vite')).rejects.toMatchObject({ code: 'FOLDER_MISSING' })
    await expect(runner.commands.start('shop', 'other')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await runner.start('shop')
    await vi.waitFor(() => expect(runner.status('shop').state).toBe('degraded'))
    expect(status('vite').detail).toContain('does not exist')
  })

  it('restarts only the processes with changed settings', async () => {
    await update({ commands: [command('a', 'x'), command('b', 'x'), command('c', 'x'), command('t', 'x', { kind: 'task' })] })
    for (const id of ['a', 'b', 'c', 't']) await runner.commands.start('shop', id)
    companion.take()
    await update({ commands: [command('a', 'x', { name: 'A' }), command('b', 'y'), command('t', 'y', { kind: 'task' })] })
    await runner.apply('shop')
    const calls: string[] = []
    await vi.waitFor(() => {
      calls.push(...companion.take())
      expect(calls.sort()).toEqual(['proc.start project:shop/command:b', 'proc.stop project:shop/command:b', 'proc.stop project:shop/command:c'])
    })
    expect(runner.status('shop').commands.map((c) => [c.id, c.state])).toEqual([['a', 'running'], ['b', 'running'], ['t', 'running']])
    // The project does not run, so its removal stops all of them.
    await runner.remove('shop')
    expect(companion.running.size).toBe(0)
  })

  it('refuses commands that are not valid', async () => {
    const refused = (c: Project['commands']): Promise<void> => expect(update({ commands: c })).rejects.toMatchObject({ code: 'INVALID' })
    await refused([command('a', 'x'), command('a', 'y')])
    await refused([command('../a', 'x')])
    await refused([command('a', ' ')])
    await refused([command('a', 'x', { cwd: '../other' })])
  })
})

describe.skipIf(!COMPANION)('commands with the real companion', () => {
  let companion: CompanionClient
  let commands: Commands
  let logs: LogReader
  const node = `"${process.execPath}"`
  const make = (): Commands => {
    const platform = process.platform
    return new Commands({ ...core, companion, environments: new Environments({ clients: () => NO_CLIENTS, ...core, mail: (p) => noMail(core).target(p.id), builds: NO_BUILDS, trust, routes, platform }), routes, platform, env: baseEnv(process.env, platform), proxy: {}, reserved: () => new Set() })
  }
  const status = (id: string): CommandStatus => commands.statuses('shop').find((c) => c.id === id)!
  const output = async (id: string): Promise<string> => (await logs.read('shop', `command-${id}.log`, null)).text.replaceAll('\r', '')

  beforeEach(async () => {
    companion = new CompanionClient(COMPANION!, ['supervise', '--data', core.data.path])
    companion.start()
    await companion.hello('0.0.0')
    commands = make()
    logs = new LogReader(core.data, core.projects)
  })
  afterEach(async () => {
    await companion.stop()
  })

  it('runs a task, and keeps its last output and result (PROC-13)', async () => {
    await writeFile(join(dir, 'shop', 'task.cjs'), 'process.stdout.write(process.argv[2] + " " + process.env.WEBSTACK_HOSTNAME); process.exitCode = Number(process.argv[3])')
    await update({ commands: [command('t', `${node} task.cjs "a  b" 3`, { kind: 'task' })] })
    await commands.start('shop', 't')
    await vi.waitFor(() => expect(status('t')).toMatchObject({ state: 'failed', exit_code: 3, detail: 'Stopped with exit code 3. a  b shop.test' }), 10_000)
    expect(await output('t')).toBe('a  b shop.test\n')
    await update({ commands: [command('t', `${node} task.cjs new 0`, { kind: 'task' })] })
    await commands.start('shop', 't')
    await vi.waitFor(() => expect(status('t')).toMatchObject({ state: 'stopped', exit_code: 0 }), 10_000)
    expect(await output('t')).toBe('new shop.test\n')

    const { started, ended } = status('t')
    await vi.waitFor(async () => {
      commands = make()
      await commands.load()
      expect(status('t')).toEqual({ id: 't', state: 'stopped', started, ended, exit_code: 0, detail: null })
    })

    // A new command with the same ID does not get the results of a deleted one.
    const t = core.projects.get('shop').commands
    await update({ commands: [] })
    await commands.apply('shop', () => false)
    await update({ commands: [...t] })
    expect(status('t')).toMatchObject({ started: null, ended: null })
    expect(await readdir(core.data.projectLogs('shop'))).toEqual([])
    commands = make()
    await commands.load()
    expect(status('t')).toMatchObject({ started: null })
  })

  it.skipIf(!FPM)('runs PHP with the settings of the project (PHP-8)', async () => {
    const { php } = await realBuilds(dir)
    commands = new Commands({ ...core, companion, environments: new Environments({ clients: () => NO_CLIENTS, ...core, mail: (p) => noMail(core).target(p.id), builds: { ...NO_BUILDS, php }, trust, routes, platform: process.platform }), routes, platform: process.platform, env: baseEnv(process.env, process.platform), proxy: {}, reserved: () => new Set() })
    await update({
      php: { line: '8.3', workers: 1, settings: { memory_limit: '99M' } },
      commands: [command('t', `php -r 'echo basename(php_ini_loaded_file()), " ", ini_get("memory_limit"), " ", ini_get("max_execution_time");'`, { kind: 'task' })],
    })
    await commands.start('shop', 't')
    await vi.waitFor(() => expect(status('t').ended).not.toBeNull(), 10_000)
    expect(await output('t')).toBe('php-cli.ini 99M 0\n')
  })

  it.skipIf(!FPM)('refuses the mail of PHP without Mailpit, and says why', async () => {
    const { php } = await realBuilds(dir)
    const mail = noMail(core, COMPANION!)
    await mail.listen()
    commands = new Commands({ ...core, companion, environments: new Environments({ clients: () => NO_CLIENTS, ...core, mail: (p) => mail.target(p.id), builds: { ...NO_BUILDS, php }, trust, routes, platform: process.platform }), routes, platform: process.platform, env: baseEnv(process.env, process.platform), proxy: {}, reserved: () => new Set() })
    await writeFile(join(dir, 'shop', 'mail.php'), `<?php var_dump(mail('to@example.com', 'Hello', str_repeat("A long line\\n", 20000), 'From: a@example.com', '-fa@example.com'));`)
    await update({ php: { line: '8.3', workers: 1 }, commands: [command('t', 'php mail.php', { kind: 'task' })] })
    await commands.start('shop', 't')
    await vi.waitFor(() => expect(status('t').ended).not.toBeNull(), 10_000)
    // The reason comes on stderr, so it can be before or after the result.
    expect((await output('t')).split('\n')).toEqual(expect.arrayContaining(['bool(false)', expect.stringContaining('Webstack did not send this mail')]))
    expect(await readFile(join(core.data.projectLogs('shop'), 'php-error.log'), 'utf8')).toMatch(/^\[\d\d-\w{3}-\d{4} [\d:]{8} UTC\] Webstack did not send this mail/)
    await vi.waitFor(() => expect(mail.has('shop')).toBe(true), 5000)
    mail.close()
  })

  it('stops the programs that a process started (PROC-7), and starts a process again after a failure', async () => {
    await writeFile(
      join(dir, 'shop', 'tree.cjs'),
      `const { spawn } = require('node:child_process')
       const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
       console.log('child ' + child.pid)
       if (!require('node:fs').existsSync('again')) setTimeout(() => { require('node:fs').writeFileSync('again', ''); process.exit(1) }, 200)`,
    )
    await update({ commands: [command('p', `${node} tree.cjs`)] })
    const seen: string[] = []
    commands.on('change', () => seen.at(-1) !== status('p').state && seen.push(status('p').state))
    await commands.start('shop', 'p')
    const children = async (): Promise<number[]> => [...(await output('p')).matchAll(/child (\d+)/g)].map((m) => Number(m[1]))
    await vi.waitFor(async () => expect(await children()).toHaveLength(2), 10_000)
    expect(stripVTControlCharacters((await output('p')).split('\n')[1]!)).toMatch(/^[\d/]+ [\d:]+ \[notice\] Webstack: stopped with exit code 1, starts again\.$/)
    const alive = (pid: number): boolean => {
      try {
        return process.kill(pid, 0)
      } catch {
        return false
      }
    }
    const [first, second] = await children()
    expect([alive(first!), alive(second!)]).toEqual([false, true])
    await commands.stop('shop', 'p')
    expect(alive(second!)).toBe(false)
    expect(status('p')).toMatchObject({ state: 'stopped', exit_code: null })
    expect(seen).toEqual(['starting', 'running', 'restarting', 'stopping', 'stopped'])
  })
})
