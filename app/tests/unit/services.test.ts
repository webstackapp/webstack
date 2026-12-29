import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProcRun } from '@shared/rpc/ProcRun'
import {
  connection, connectionUrl, databaseUrl, envLines, hasOldLogin, instanceName, loginProblem, servicePackage, wordpressDefines, type ServiceId,
} from '@shared/service'
import { NO_BUILDS, type Builds, type ServiceBuild } from '../../src/main/builds'
import { phpIni } from '../../src/main/config/php'
import { openCore, type Core } from '../../src/main/core'
import { clientCommand } from '../../src/main/services/client'
import { prepareImport } from '../../src/main/services/dump'
import { accountSql, dropSql, planService, type EngineInput } from '../../src/main/services/engines'
import { Services } from '../../src/main/services/services'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion } from '../helpers/companion'

const service = (pkg: string, line: string | null): ServiceBuild => ({
  path: `/b/${pkg}`, version: `${line ?? '9'}.1`, server: `/b/${pkg}/server`, client: `/b/${pkg}/client`, dump: `/b/${pkg}/dump`, restore: null,
  init: `/b/${pkg}/init`, initSql: [], share: `/b/${pkg}/share`, stop: { method: 'signal' },
})
const builds: Builds = { ...NO_BUILDS, service }

let dir: string
let core: Core
let companion: FakeCompanion
let services: Services
/** The SQL that the client got, and the other programs that ran. */
let ran: string[]
/** A program that gets this SQL, or has these arguments, fails. */
let fails: RegExp | null
/** The state that PostgreSQL writes when it starts. */
let postgres: string
const open = async (platform: NodeJS.Platform = 'linux', b = builds) => {
  core = await openCore(new DataFolder(join(dir, 'data')))
  companion = new FakeCompanion()
  ran = []
  fails = null
  postgres = 'ready'
  const call = companion.call.bind(companion)
  companion.call = async <T>(method: string, params?: unknown): Promise<T> => {
    const { argv, stdin } = params as ProcRun
    if (method === 'proc.start' && argv[0] === '/b/postgresql/server') await writeFile(join(argv[2]!, 'postmaster.pid'), `7\n${postgres}   \n`)
    if (method === 'proc.run') {
      const text = stdin && argv[0]!.endsWith('client') ? await readFile(stdin, 'utf8') : argv.join(' ')
      ran.push(text)
      if (fails?.test(text)) return { exit_code: 1, stdout: '', stderr: 'ERROR 1064: no', timed_out: false } as T
      const dump = argv.find((a) => a.startsWith('--result-file='))
      if (dump) await writeFile(dump.slice(14), `-- data of ${argv.at(-1)}\n`)
    }
    return call<T>(method, params)
  }
  services = new Services({ ...core, companion, builds: b, platform, env: { PATH: '/bin', SECRET: 'x' } })
}
const add = async (name: string) => {
  await mkdir(join(dir, name), { recursive: true })
  return core.projects.create({ name, root: join(dir, name), mode: 'static' })
}
const attach = (project: string, id: ServiceId, line: string, dedicated = false, database?: string) =>
  services.attach(project, { service: id, line, dedicated, ...(database !== undefined && { database }) })
const state = (id: string) => services.list().instances.find((i) => i.id === id)
const stopped = (id: string) => expect.poll(() => state(id)?.state).toBe('stopped')

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-svc-')))
  await open()
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))

describe('Services', () => {
  it('makes one shared instance for each version, and one for each project that wants its own (SVC-10, SVC-11)', async () => {
    for (const p of ['shop', 'blog', 'api']) await add(p)
    expect(await attach('shop', 'mysql', '8.4')).toMatchObject({ id: 'mysql-8.4-shared', port: 3306, project: null })
    expect((await attach('blog', 'mysql', '8.4')).id).toBe('mysql-8.4-shared')
    expect(await attach('api', 'mysql', '8.4', true)).toMatchObject({ id: 'mysql-8.4-api', port: 3307, project: 'api' })
    expect(await attach('api', 'mariadb', '11.8')).toMatchObject({ id: 'mariadb-11.8-shared', port: 3308 })
    expect(await attach('api', 'redis', '9')).toMatchObject({ id: 'redis-shared', port: 6379, admin_password: null })
    expect(await attach('api', 'mailpit', '1', true)).toMatchObject({ id: 'mailpit', port: 1025, web_port: 8025, project: null })
    await expect(attach('api', 'redis', '9')).rejects.toMatchObject({ code: 'IN_USE' })
    expect(state('mysql-8.4-shared')).toMatchObject({ projects: ['blog', 'shop'], databases: [{ name: 'blog', project: 'blog' }, { name: 'shop', project: 'shop' }], version: '8.4.1' })
    await open()
    expect(core.instances.all()).toHaveLength(5)
    if (process.platform !== 'win32') expect((await stat(core.data.instance('mailpit'))).mode & 0o777).toBe(0o600)
  })

  it('takes the next free port if a different program has the standard port, and keeps it', async () => {
    await add('shop')
    companion.busyPorts.add(5432)
    const { id } = await attach('shop', 'postgresql', '17')
    expect(state(id)?.port).toBe(5433)
    companion.busyPorts.clear()
    await services.startProject('shop')
    expect(state(id)).toMatchObject({ port: 5433, state: 'running' })
    services.stopProject('shop')
    await stopped(id)
    // The .env file of the project has the port, so the app does not change it.
    companion.busyPorts.add(5433)
    await services.startProject('shop')
    expect(state(id)).toMatchObject({ port: 5433, state: 'failed', detail: expect.stringContaining('"httpd" (process 7)') as string })
    expect(services.parts('shop')).toEqual([{ id: `instance:${id}/server`, name: 'PostgreSQL 17', ok: false, ended: true, detail: expect.stringContaining('5433') as string }])
    await expect(services.setPort(id, 5433)).resolves.toBeUndefined()
    await services.setPort(id, 5440)
    await expect.poll(() => state(id)).toMatchObject({ port: 5440, state: 'running' })
  })

  it('runs while a project or the user needs it (SVC-13)', async () => {
    for (const p of ['shop', 'blog']) await add(p)
    const { id } = await attach('shop', 'redis', '9')
    await attach('blog', 'redis', '9')
    await Promise.all([services.startProject('shop'), services.startProject('blog')])
    expect(companion.take()).toEqual([`proc.start instance:${id}/server`])
    services.stopProject('shop')
    await services.refresh()
    expect(state(id)?.state).toBe('running')
    services.stopProject('blog')
    await stopped(id)

    await services.start(id)
    await services.startProject('shop')
    services.stopProject('shop')
    await services.refresh()
    expect(state(id)?.state).toBe('running')
    await services.stop(id)
    expect(state(id)?.state).toBe('stopped')

    await services.startProject('shop')
    await services.stop(id)
    expect(services.parts('shop')).toMatchObject([{ ok: false, detail: 'Stopped' }])
    await services.pin(id, true)
    await expect.poll(() => state(id)?.state).toBe('running')
    companion.running.clear()
    companion.emit('exit')
    expect(state(id)?.state).toBe('stopped')
    companion.emit('ready')
    await expect.poll(() => state(id)?.state).toBe('running')
  })

  it('turns on the PHP extension for Redis, if the user did not turn it off', async () => {
    for (const p of ['shop', 'blog']) {
      await add(p)
      await core.projects.update(p, { mode: 'php', php: { line: '8.3', workers: 1, extensions: p === 'blog' ? { redis: false } : { xdebug: true } } })
      await attach(p, 'redis', '9')
      await attach(p, 'mysql', '8.4')
    }
    expect(['shop', 'blog'].map((p) => core.projects.get(p).php!.extensions)).toEqual([{ redis: true, xdebug: true }, { redis: false }])
  })

  it('says why a service does not run', async () => {
    await add('shop')
    const { id } = await attach('shop', 'redis', '9')
    companion.broken.add(`instance:${id}/server`)
    await services.startProject('shop')
    expect(services.parts('shop')).toMatchObject([{ ok: false, ended: true, detail: 'Stopped with exit code 78. It does not start again by itself.' }])
    await expect(services.start(id)).rejects.toMatchObject({ code: 'COMPANION' })
    await open('linux', NO_BUILDS)
    await expect(services.startProject('shop')).rejects.toMatchObject({ code: 'BUILD_MISSING', message: 'Redis-compatible is not installed.' })
  })

  it('starts a service when its port is free again, and then checks the account of the project', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await add('shop')
      const { id, port } = await attach('shop', 'mysql', '8.4')
      companion.busyPorts.add(port)
      await services.startProject('shop')
      expect(services.parts('shop')).toMatchObject([{ ok: false, detail: `The port ${port} of MySQL 8.4 is in use by "httpd" (process 7). Stop that program, or change the port. Webstack starts MySQL 8.4 when the port is free.` }])
      await vi.advanceTimersByTimeAsync(6000)
      expect(state(id)?.state).toBe('failed')
      expect(ran).toEqual([])
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(services.parts('shop')).toMatchObject([{ ok: true }]))
      await vi.waitFor(() => expect(ran.join()).toContain("CREATE USER IF NOT EXISTS 'shop'"))

      // The project stops, so nothing needs the service.
      services.stopProject('shop')
      await vi.waitFor(() => expect(state(id)?.state).toBe('stopped'))
      companion.busyPorts.add(port)
      await services.startProject('shop')
      services.stopProject('shop')
      await vi.waitFor(() => expect(state(id)?.state).toBe('stopped'))
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(state(id)?.state).toBe('stopped')
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits until PostgreSQL accepts clients', async () => {
    await add('shop')
    const { id } = await attach('shop', 'postgresql', '18')
    postgres = 'starting'
    const start = services.startProject('shop')
    await expect.poll(() => state(id)?.state).toBe('running')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(ran.filter((text) => text.includes('CREATE'))).toEqual([])
    await writeFile(join(core.data.instanceData(id), 'postmaster.pid'), '7\nready   \n')
    await start
    expect(ran.at(-1)).toContain('CREATE')
  })

  it('makes a shared instance before a project needs it', async () => {
    expect(await services.add('postgresql', '18')).toMatchObject({ id: 'postgresql-18-shared', port: 5432, project: null })
    await expect(services.add('postgresql', '18')).rejects.toMatchObject({ code: 'IN_USE' })
    await add('shop')
    expect((await attach('shop', 'postgresql', '18')).id).toBe('postgresql-18-shared')
    await open('linux', NO_BUILDS)
    expect(services.parts('shop')).toMatchObject([{ ok: false, detail: 'Not installed' }])
  })

  it('makes the data in a new folder, and removes a folder that is not complete', async () => {
    await add('shop')
    const { id } = await attach('shop', 'mysql', '9.7')
    const data = core.data.instanceData(id)
    await mkdir(`${data}.new`, { recursive: true })
    await writeFile(join(`${data}.new`, 'half'), '')
    companion.configError = 'ERROR no space'
    await services.startProject('shop')
    expect(state(id)).toMatchObject({ state: 'failed', detail: 'ERROR no space' })
    await expect(stat(data)).rejects.toThrow()
    companion.configError = null
    await services.startProject('shop')
    expect(state(id)?.state).toBe('running')
    await expect(stat(join(data, 'half'))).rejects.toThrow()
    ran = []
    await services.startProject('shop')
    expect(ran).toEqual([expect.stringContaining('CREATE DATABASE IF NOT EXISTS `shop`')])
    expect(ran[0]).not.toContain('mysql_native_password')
  })

  it('keeps the databases of a project that leaves, and gives them back (PRJ-52)', async () => {
    await add('shop')
    const { id } = await attach('shop', 'mysql', '8.4')
    await services.startProject('shop')
    await services.addDatabase('shop', id, 'shop_test')
    await expect(services.addDatabase('shop', id, 'mysql')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(services.addDatabase('shop', id, 'a`b')).rejects.toMatchObject({ code: 'INVALID' })
    const { account } = core.projects.get('shop').services[0]!
    await expect(services.delete(id, 'MySQL 8.4')).rejects.toMatchObject({ code: 'IN_USE' })
    await expect(services.detach('shop', id, 'instance')).rejects.toMatchObject({ code: 'INVALID' })
    ran = []
    await services.detach('shop', id, ['shop_test'])
    expect(ran).toEqual(['DROP DATABASE IF EXISTS `shop_test`;\n'])
    expect(core.projects.get('shop').services).toEqual([])
    expect(state(id)?.databases).toEqual([{ name: 'shop', project: null }])

    // A new database does not get the name of the old one, unless the user selects it.
    expect(services.proposeDatabase('shop', { service: 'mysql', line: '8.4', dedicated: false })).toBe('shop_2')
    await attach('shop', 'mysql', '8.4', false, 'shop')
    expect(core.projects.get('shop').services[0]!.account).toEqual({ ...account, databases: ['shop'] })
    await services.detach('shop', id, [])
    ran = []
    await services.dropDatabase(id, 'shop')
    expect(ran).toEqual(["DROP DATABASE IF EXISTS `shop`;\nDROP USER IF EXISTS 'shop'@'%';\n"])
    await expect(services.delete(id, 'mysql')).rejects.toMatchObject({ code: 'INVALID' })
    await services.delete(id, 'mysql 8.4 ')
    await expect(stat(core.data.instanceData(id))).rejects.toThrow()
    expect(services.list().instances).toEqual([])
  })

  it('deletes the instance of one project with the project', async () => {
    await add('shop')
    const { id } = await attach('shop', 'postgresql', '19', true)
    await services.startProject('shop')
    await services.detach('shop', id, [])
    expect(instanceName(core.instances.get(id))).toBe('PostgreSQL 19 (shop)')
    await attach('shop', 'postgresql', '19', true, 'shop')
    await services.detach('shop', id, 'instance')
    expect(core.instances.all()).toEqual([])
  })

  it('gives the instance of a removed project to a different project', async () => {
    for (const p of ['shop', 'blog', 'api']) await add(p)
    const { id } = await attach('shop', 'mysql', '8.4', true)
    const input = { service: 'mysql', line: '8.4', dedicated: true, left: id } as const
    const { account } = core.projects.get('shop').services[0]!
    expect(state(id)?.left).toBe(false)
    await expect(services.attach('blog', input)).rejects.toMatchObject({ code: 'IN_USE', message: 'MySQL 8.4 belongs to a different project.' })
    await services.detach('shop', id, [])
    expect(state(id)?.left).toBe(false)
    await core.projects.remove('shop')
    expect(state(id)?.left).toBe(true)
    // Its databases are there.
    expect(services.proposeDatabase('blog', input)).toBe('blog')
    await expect(services.attach('blog', { ...input, line: '9.7' })).rejects.toMatchObject({ code: 'INVALID' })
    expect(await services.attach('blog', { ...input, database: 'shop' })).toMatchObject({ id, project: 'blog' })
    expect(core.projects.get('blog').services).toEqual([{ instance: id, account }])
    expect(state(id)).toMatchObject({ left: false, projects: ['blog'], kept: [] })
    await expect(services.attach('api', input)).rejects.toMatchObject({ code: 'IN_USE' })
  })

  it('does not take the instance of a project that it cannot read', async () => {
    await add('shop')
    const { id } = await attach('shop', 'mysql', '8.4', true)
    await writeFile(core.data.project('shop'), '{')
    await open()
    expect(state(id)).toMatchObject({ projects: [], left: false })
  })

  it('moves the databases of a project, and leaves a copy (SVC-33)', async () => {
    for (const p of ['shop', 'blog']) await add(p)
    const old = (await attach('shop', 'mysql', '8.4')).id
    await services.startProject('shop')
    await services.addDatabase('shop', old, 'shop_test')
    const { account } = core.projects.get('shop').services[0]!
    // The account exists already in the other instance.
    const { id } = await attach('blog', 'mysql', '9.7')
    await core.projects.setServices('blog', [{ instance: id, account: { databases: ['blog'], user: 'shop', password: 'Abc12345' } }])
    await expect(services.move('shop', old, { line: '8.4', dedicated: false })).rejects.toMatchObject({ code: 'IN_USE' })
    ran = []
    expect((await services.move('shop', old, { line: '9.7', dedicated: false })).id).toBe(id)
    expect(ran.slice(-4)).toEqual([expect.stringMatching(/dump.* shop$/), '-- data of shop\n', expect.stringMatching(/dump.* shop_test$/), '-- data of shop_test\n'])
    const now = { ...account, user: 'shop_2' }
    expect(core.projects.get('shop').services).toEqual([{ instance: id, account: now }])
    expect(state(old)).toMatchObject({ projects: [], kept: [account] })
    // The project runs, so its new instance runs, and the old one stops.
    await stopped(old)
    expect(state(id)?.state).toBe('running')
    expect(ran.join('')).not.toContain('DROP')

    // The user can go back, and can move again only without the copy.
    await services.useCopy('shop', id, old)
    expect(core.projects.get('shop').services).toEqual([{ instance: old, account }])
    expect(state(id)).toMatchObject({ kept: [now], projects: ['blog'] })
    await expect(services.move('shop', old, { line: '9.7', dedicated: false })).rejects.toThrow('has a database "shop" already')
    expect(state(id)?.kept).toEqual([now])
    ran = []
    await services.deleteCopy('shop', old, id)
    expect(ran.at(-1)).toBe("DROP DATABASE IF EXISTS `shop`;\nDROP DATABASE IF EXISTS `shop_test`;\nDROP USER IF EXISTS 'shop_2'@'%';\n")
    expect(state(id)?.kept).toEqual([])
    await expect(services.deleteCopy('shop', old, id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('changes nothing if a move fails', async () => {
    for (const p of ['shop', 'blog']) await add(p)
    const old = (await attach('shop', 'postgresql', '16', true)).id
    await core.projects.update('shop', { php: { line: '7.3', workers: 1 } })
    const before = JSON.stringify([core.projects.get('shop').services, core.instances.all()])
    fails = /pg_dump|dump/
    await expect(services.move('shop', old, { line: '18', dedicated: true })).rejects.toThrow('ERROR 1064')
    expect(JSON.stringify([core.projects.get('shop').services, core.instances.all()])).toBe(before)
    await expect(stat(core.data.instanceData('postgresql-18-shop'))).rejects.toThrow()

    // The other databases of an instance stay.
    const { id } = await attach('blog', 'postgresql', '18')
    ran = []
    await expect(services.move('shop', old, { line: '18', dedicated: false })).rejects.toThrow('ERROR 1064')
    expect(ran.at(-1)).toBe('DROP DATABASE IF EXISTS "shop" WITH (FORCE);\nDROP ROLE IF EXISTS "shop";\n')
    expect(state(id)?.databases).toEqual([{ name: 'blog', project: 'blog' }])

    const mysql = (await attach('shop', 'mysql', '8.4')).id
    await expect(services.move('shop', mysql, { line: '9.7', dedicated: false })).rejects.toThrow('PHP 7.3 cannot log in')
    const redis = (await attach('shop', 'redis', '9')).id
    await expect(services.move('shop', redis, { line: '9', dedicated: true })).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('deletes the old instance of a project with the copy, if it has no other database', async () => {
    await add('shop')
    const old = (await attach('shop', 'mariadb', '11.8', true)).id
    await services.startProject('shop')
    const { id } = await services.move('shop', old, { line: '12.3', dedicated: true })
    await services.deleteCopy('shop', id, old)
    expect(core.instances.all().map((i) => i.id)).toEqual([id])
    await expect(stat(core.data.instanceData(old))).rejects.toThrow()
  })

  it('shows a project with an old PHP version that cannot log in', async () => {
    await add('shop')
    const { id } = await attach('shop', 'mysql', '9.7')
    await core.projects.update('shop', { php: { line: '7.3', workers: 1 } })
    await services.startProject('shop')
    expect(services.parts('shop')).toMatchObject([{ ok: false, detail: 'PHP 7.3 cannot log in to MySQL 9.7. Use MySQL 8.4, or PHP 7.4 or later.' }])
    await expect(attach('shop', 'mysql', '9.7', true)).rejects.toMatchObject({ code: 'INVALID' })
    expect(state(id)?.state).toBe('running')
  })

  it('uses the old login of PostgreSQL only for old PHP builds for Windows', async () => {
    for (const [platform, line, method] of [['win32', '7.3', 'md5'], ['win32', '7.4', 'scram-sha-256'], ['linux', '7.3', 'scram-sha-256']] as const) {
      await open(platform)
      const name = `shop-${platform}-${line.replace('.', '')}`
      await add(name)
      await core.projects.update(name, { php: { line, workers: 1 } })
      await attach(name, 'postgresql', '18')
      await services.startProject(name)
      expect(ran.at(-1)).toContain(`SET password_encryption = '${method}'`)
    }
  })

  it('shows files that it cannot read, and does not use their names', async () => {
    await mkdir(core.data.instances, { recursive: true })
    await writeFile(core.data.instance('redis-shared'), '{')
    await open()
    await add('shop')
    expect(services.list().problems).toHaveLength(1)
    expect((await attach('shop', 'redis', '9')).id).toBe('redis-shared-2')
  })
})

const input = (id: ServiceId, line: string, platform: NodeJS.Platform, build: Partial<ServiceBuild> = {}): EngineInput => ({
  instance: { schema: 1, id: 'x', service: id, line, project: null, port: 7000, web_port: id === 'mailpit' ? 7001 : null, pinned: false, admin_password: 'Secret123', kept: [] },
  build: { ...service(id, line), ...build }, platform, configDir: join('/d', 'config', 'instances', 'x'), dataDir: join('/d', 'data', 'x'), runDir: join('/d', 'run', 'x'),
  logDir: join('/d', 'logs', 'x'), logs: { max_bytes: 1000, keep: 3 }, socket: platform === 'win32' ? null : join('/d', 'run', 'x.sock'), env: { PATH: '/bin' },
})
const text = (i: EngineInput) => Object.values(planService(i).files).join('')

describe('how the servers start', () => {
  it('starts MySQL with its own settings only', () => {
    const unix = planService(input('mysql', '8.4', 'linux'))
    expect(text(input('mysql', '8.4', 'linux'))).toMatch(/bind-address = 127\.0\.0\.1[^]*mysql-native-password = ON\nauthentication_policy = \*:mysql_native_password,,\n[^]*!include .*user\.cnf\n/)
    expect(text(input('mysql', '9.7', 'linux'))).not.toContain('native')
    expect(text(input('mariadb', '11.8', 'linux'))).not.toMatch(/mysqlx|native/)
    expect(unix.start).toMatchObject({ stop: { method: 'signal', signal: 'TERM', timeout_ms: 15_000 }, ready: { tcp: '127.0.0.1:7000', greeting: true }, env_clear: true })
    // Other users of the computer can see the arguments.
    expect(JSON.stringify(unix.start.argv)).not.toContain('Secret123')
  })
  it('gives PostgreSQL no administrator rights on Windows', () => {
    expect(planService(input('postgresql', '18', 'win32')).start.limited).toBe(true)
    expect(text(input('postgresql', '18', 'win32'))).toMatch(/hba_file = '\/d\/config\/instances\/x\/pg_hba\.conf'[^]*127\.0\.0\.1\/32 md5/)
    expect(text(input('postgresql', '18', 'linux'))).not.toContain('md5')
    expect(planService(input('postgresql', '18', 'linux')).start.limited).toBeUndefined()
    expect(planService(input('mysql', '8.4', 'win32')).start.limited).toBeUndefined()
  })
  it('stops the servers on Windows with a command', () => {
    const stop = { method: 'command' as const, command: ['/b/mysqladmin.exe', '--port={port}', '--user={user}', 'shutdown'] }
    const { start } = planService(input('mysql', '8.4', 'win32', { stop }))
    expect(start.argv).toContain('--console')
    expect(start.stop).toEqual({ method: 'command', argv: ['/b/mysqladmin.exe', '--port=7000', '--user=root', 'shutdown'], env: { MYSQL_PWD: 'Secret123' }, timeout_ms: 15_000, direct: { kind: 'event', name: 'mysqld{pid}_shutdown' } })
    const direct = (service: 'mariadb' | 'postgresql' | 'redis', line: string): unknown => planService(input(service, line, 'win32', { stop })).start.stop?.direct
    expect(direct('mariadb', '11.8')).toEqual({ kind: 'event', name: 'MySQLShutdown{pid}' })
    expect(direct('postgresql', '17')).toEqual({ kind: 'postgres', pid_file: join('/d', 'data', 'x', 'postmaster.pid') })
    expect(direct('redis', '8')).toEqual({ kind: 'tcp', address: '127.0.0.1:7000', text: 'SHUTDOWN SAVE\r\n' })
    expect(text(input('mysql', '8.4', 'win32'))).not.toContain('socket')
    expect(text(input('postgresql', '17', 'win32'))).toContain("unix_socket_directories = ''")
  })
  it('gives Redis relative paths', () => {
    const { start, files } = planService(input('redis', '8', 'win32'))
    expect(start).toMatchObject({ argv: ['/b/redis/server', '../../config/instances/x/server.conf'], cwd: join('/d', 'data', 'x') })
    expect(Object.values(files)[0]).toContain('include ../../config/instances/x/user.conf')
  })
  it('waits for the web page of Mailpit', () => {
    expect(planService(input('mailpit', '1', 'linux')).start).toMatchObject({ ready: { tcp: '127.0.0.1:7001' } })
  })
  it('has the packages of each system', () => {
    expect([servicePackage('redis', 'win32'), servicePackage('redis', 'linux'), servicePackage('mysql', 'win32')]).toEqual(['redis', 'valkey', 'mysql'])
  })
})

describe('SQL for accounts', () => {
  const account = { user: 'my_shop', password: 'Abc12345', databases: ['my_shop'] }
  it('gives rights on the databases of the project only', () => {
    // Without the backslash, `myxshop` would be included.
    expect(accountSql('mysql', account, false)).toContain("GRANT ALL PRIVILEGES ON `my\\_shop`.* TO 'my_shop'@'%';")
    expect(accountSql('mysql', account, true)).toContain('WITH mysql_native_password BY')
    expect(accountSql('mariadb', account, true)).not.toContain('WITH')
    expect(accountSql('postgresql', account, false)).toContain('REVOKE ALL ON DATABASE "my_shop" FROM PUBLIC;')
    expect(accountSql('postgresql', account, false)).toContain("SET password_encryption = 'scram-sha-256';")
    expect(accountSql('postgresql', account, true)).toContain("SET password_encryption = 'md5';")
    expect(dropSql('postgresql', ['my_shop'], 'my_shop')).toBe('DROP DATABASE IF EXISTS "my_shop" WITH (FORCE);\nDROP ROLE IF EXISTS "my_shop";\n')
  })
})

describe('files that the user imports', () => {
  const run = async (kind: 'mysql' | 'postgresql', lines: string[] | Buffer) => {
    const [from, to] = [join(dir, 'in'), join(dir, 'out')]
    await writeFile(from, Array.isArray(lines) ? lines.join('\n') : lines)
    const { kind: result } = await prepareImport(kind, from, to, 'key')
    return result === 'sql' ? readFile(to, 'utf8') : result
  }
  it('leaves out what belongs to the old server (MySQL)', async () => {
    const lines = [
      '/*M!999999\\- enable the sandbox mode */ ', '/*!40000 DROP DATABASE IF EXISTS `old`*/;', 'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `old`;', 'USE `old`;',
      "SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ 'a:1-5,", "b:1-7';", 'CREATE TABLE t (a text);', "INSERT INTO t VALUES ('DEFINER=`a`@`b`');",
      '/*!50013 DEFINER=`root`@`localhost` SQL SECURITY DEFINER */', 'USE `old`;', 'SELECT 1',
    ]
    expect((await run('mysql', lines)).split('\n')).toEqual([
      'CREATE TABLE t (a text);', "INSERT INTO t VALUES ('DEFINER=`a`@`b`');", '/*!50013  SQL SECURITY DEFINER */', 'SELECT 1',
    ])
    await expect(run('mysql', ['USE a;', 'USE b;'])).rejects.toThrow('more than one database')
  })
  it('leaves out what belongs to the old server (PostgreSQL)', async () => {
    const lines = [
      '\\restrict abc', 'SET transaction_timeout = 0;', 'CREATE SCHEMA public;', 'COPY public.t (a) FROM stdin;', 'GRANT ALL ON x TO y;', '\\.',
      'ALTER TABLE public.t OWNER TO old;', 'GRANT ALL ON TABLE public.t TO old;', '\\unrestrict abc',
    ]
    expect((await run('postgresql', lines)).split('\n')).toEqual(['\\restrict key', 'COPY public.t (a) FROM stdin;', 'GRANT ALL ON x TO y;', '\\.', ''])
    expect(await run('postgresql', Buffer.from('PGDMP\u0001'))).toBe('restore')
    await expect(run('mysql', Buffer.from('PGDMP\u0001'))).rejects.toMatchObject({ code: 'INVALID' })
  })
  it('reads compressed files, and lines of any length', async () => {
    const long = `INSERT INTO t VALUES ('${'é'.repeat(200_000)}');`
    expect(await run('mysql', gzipSync(`USE a;\n${long}`))).toBe(long)
    await expect(run('mysql', Buffer.concat([gzipSync('SELECT 1;').subarray(0, 15)]))).rejects.toMatchObject({ code: 'INVALID' })
    await expect(run('mysql', Buffer.from('PK\u0003\u0004'))).rejects.toThrow('ZIP')
  })
})

describe('connection details (SVC-23)', () => {
  const account = { user: 'shop', password: 'Abc12345', databases: ['shop', 'shop_test'] }
  const mysql = connection({ service: 'mysql', port: 3306 }, account)
  it('has text for frameworks', () => {
    expect(envLines(mysql)).toBe('DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=shop\nDB_USERNAME=shop\nDB_PASSWORD=Abc12345\n')
    expect(envLines(connection({ service: 'postgresql', port: 5432 }, account))).toContain('DB_CONNECTION=pgsql')
    expect(envLines(connection({ service: 'redis', port: 6379 }, null))).toContain('REDIS_PORT=6379')
    expect(envLines(connection({ service: 'mailpit', port: 1025 }, null))).toContain('MAIL_PORT=1025')
    expect(databaseUrl({ ...mysql, service: 'mariadb' })).toBe('mysql://shop:Abc12345@127.0.0.1:3306/shop')
    expect(connectionUrl(connection({ service: 'redis', port: 6379 }, null))).toBe('redis://127.0.0.1:6379')
    expect(wordpressDefines(mysql)).toContain("define( 'DB_HOST', '127.0.0.1:3306' );")
    expect(wordpressDefines({ ...mysql, service: 'postgresql' })).toBeNull()
  })
  it('makes the command of a database program without a shell', () => {
    expect(clientCommand('open -a "My App" {url} --db={database};{x}', mysql)).toEqual(['open', '-a', 'My App', 'mysql://shop:Abc12345@127.0.0.1:3306/shop', '--db=shop;{x}'])
    expect(() => clientCommand('  ', mysql)).toThrow()
  })
  it('knows the PHP versions with the old login', () => {
    const php = (line: string) => ({ php: { line, build: null, extensions: {}, custom_extensions: [], settings: {}, workers: 1 } })
    expect(['7.0', '7.3', '7.4', '8.5'].map((l) => hasOldLogin(php(l)))).toEqual([true, true, false, false])
    expect(hasOldLogin({ php: null })).toBe(false)
    expect([loginProblem(php('7.3'), 'mysql', '8.4'), loginProblem(php('8.4'), 'mysql', '9.7'), loginProblem(php('7.3'), 'mariadb', '11.8')]).toEqual([null, null, null])
  })
})

describe('mail of PHP (SVC-41)', () => {
  const ini = async (platform: NodeJS.Platform) => {
    await open(platform)
    await add('shop')
    await core.projects.update('shop', { mode: 'php', php: { line: '8.3', workers: 1 } })
    await attach('shop', 'mailpit', '1')
    const project = core.projects.get('shop')
    const build = { path: '/b', version: '8.3.1', php: '/b/php', fpm: null, cgi: null, extDir: '/b/ext', extensions: [] }
    const mail = services.mail(project)
    expect(mail).toEqual({ exe: '/b/mailpit/server', port: 1025 })
    return phpIni({ project, build, platform, customDir: '/c', runDir: '/r', logDir: '/l', cafile: null, timezone: 'UTC', mail: { exe: '/my "b/mailpit', port: 1025 } }, 'web')
  }
  it('uses the program of Mailpit on macOS and Linux, and SMTP on Windows', async () => {
    expect(await ini('linux')).toContain(`sendmail_path = '"/my \\"b/mailpit" sendmail --smtp-addr=127.0.0.1:1025 -t'`)
    await rm(join(dir, 'data'), { recursive: true })
    expect(await ini('win32')).toMatch(/^SMTP = 127\.0\.0\.1\nsmtp_port = 1025$/m)
  })
})
