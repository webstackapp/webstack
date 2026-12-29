// Services with real servers. `TEST_SERVICES` is a data folder that has the
// builds. Without it, the test is skipped. live-catalog.spec.ts makes the
// folder (LIVE_CATALOG_KEEP).
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Instance } from '@shared/service'
import { exactBuild, InstalledBuilds } from '../../src/main/catalog/installed'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { Services } from '../../src/main/services/services'
import { DataFolder } from '../../src/main/storage/data-folder'
import { COMPANION } from '../helpers/programs'

const BUILDS = process.env['TEST_SERVICES']
const exec = promisify(execFile)
const LINES = [
  ['mysql', '8.4'], ['mysql', '9.7'], ['mariadb', '10.11'], ['mariadb', '11.4'], ['mariadb', '11.8'], ['mariadb', '12.3'],
  ['postgresql', '15'], ['postgresql', '16'], ['postgresql', '17'], ['postgresql', '18'], ['postgresql', '19'],
] as const
const all = new InstalledBuilds(join(BUILDS ?? '/none', 'builds'))
await all.scan()
const has = (service: string, line: string) => all.newest(service, line) !== null

describe.skipIf(!COMPANION || !BUILDS)('services with real servers', () => {
  let dir: string
  let core: Core
  let companion: CompanionClient
  let services: Services
  let builds = all
  const stopCompanion = async () => {
    await companion.stop()
  }
  const open = async () => {
    const data = new DataFolder(join(dir, 'data'))
    core = await openCore(data)
    companion = new CompanionClient(COMPANION!, ['supervise', '--data', data.path])
    companion.start()
    services = new Services({ ...core, companion, builds, portOffset: 10_000 + (process.pid % 200) * 100 })
    await companion.hello('0.0.0')
  }
  const add = async (name: string) => {
    await mkdir(join(dir, name))
    return core.projects.create({ name, root: join(dir, name), mode: 'static' })
  }
  const state = (id: string) => services.list().instances.find((i) => i.id === id)
  const until = async (id: string, wanted: string) => {
    await expect.poll(() => state(id)?.state, { timeout: 30_000 }).toBe(wanted)
  }
  /** Runs one statement as an account of a project. */
  const query = async (i: Instance, project: string, sql: string, database?: string) => {
    const { user, password, databases } = core.projects.get(project).services.find((s) => s.instance === i.id)!.account!
    const client = builds.service(i.service, i.line)!.client!
    const db = database ?? databases[0]!
    const { port } = core.instances.get(i.id)
    const login = ['-h', '127.0.0.1', ...(i.service === 'postgresql' ? ['-p', String(port), '-U', user, '-d', db] : [`-P${port}`, `-u${user}`])]
    const env = { ...process.env, MYSQL_PWD: password, PGPASSWORD: password, PGCLIENTENCODING: 'UTF8' }
    const work =
      i.service === 'postgresql'
        ? exec(client, ['-X', '-q', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1', ...login, '-f', '-'], { env })
        : exec(client, ['--no-defaults', ...login, '-N', '-B', '--default-character-set=utf8mb4', '-e', sql, db], { env })
    // On Windows, psql does not read the arguments as UTF-8. An error of a program that ended is in `work`.
    work.child.stdin!.on('error', () => undefined).end(sql)
    const { stdout } = await work
    return stdout.replaceAll('\r\n', '\n').trim()
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws ser-')))
    builds = all
    await open()
  })
  afterEach(async () => {
    await stopCompanion()
    await rm(dir, { recursive: true, force: true })
  })

  for (const [service, line] of LINES) {
    it.skipIf(!has(service, line))(`${service} ${line}: databases, accounts, export and import`, { timeout: 180_000 }, async () => {
      await add('My Shop')
      await add('blog')
      const i = await services.attach('my-shop', { service, line, dedicated: false })
      await services.attach('blog', { service, line, dedicated: false })
      expect(core.instances.all()).toHaveLength(1)
      await services.startProject('my-shop')
      expect(services.parts('my-shop')).toEqual([expect.objectContaining({ ok: true, detail: null })])
      await services.startProject('blog')

      // Each account has only its own databases.
      expect(core.projects.get('my-shop').services[0]!.account).toMatchObject({ databases: ['my_shop'], user: 'my_shop' })
      await query(i, 'my-shop', "CREATE TABLE t (id int, name varchar(20)); INSERT INTO t VALUES (1, 'Caffè €'), (2, 'USE x;')")
      await expect(query(i, 'blog', 'SELECT 1', 'my_shop')).rejects.toThrow(/denied/i)
      await services.addDatabase('my-shop', i.id, 'my_shop_test')
      await query(i, 'my-shop', 'CREATE TABLE a (id int)', 'my_shop_test')
      await expect(services.addDatabase('blog', i.id, 'my_shop')).rejects.toMatchObject({ code: 'IN_USE' })

      // Export and import, plain and compressed.
      const [plain, zip] = [join(dir, 'a b.sql'), join(dir, 'a.sql.gz')]
      await services.exportFile(i.id, 'my_shop', plain)
      await services.exportFile(i.id, 'my_shop', zip)
      expect(await readFile(plain, 'utf8')).toContain('Caffè €')
      if (process.platform !== 'win32') expect([(await stat(plain)).mode & 0o777, (await stat(zip)).mode & 0o777]).toEqual([0o600, 0o600])
      expect(gunzipSync(await readFile(zip)).toString()).toContain('Caffè €')
      await services.importFile(i.id, 'blog', zip)
      expect(await query(i, 'blog', 'SELECT name FROM t ORDER BY id')).toMatch(/^Caffè €\r?\nUSE x;$/)
      await writeFile(join(dir, 'bad.sql'), 'SELECT nothing_here;\n')
      await expect(services.importFile(i.id, 'blog', join(dir, 'bad.sql'))).rejects.toThrow(/nothing_here/)

      // The data is there after a restart. The instance stops with its last project.
      services.stopProject('blog')
      services.stopProject('my-shop')
      await until(i.id, 'stopped')
      expect(state(i.id)?.detail).toBeNull()
      await services.startProject('my-shop')
      expect(await query(i, 'my-shop', 'SELECT count(*) FROM t')).toBe('2')

      // A project leaves its databases, and a new one gets them.
      const before = core.projects.get('my-shop').services[0]!.account
      await services.detach('my-shop', i.id, ['my_shop_test'])
      expect(core.instances.get(i.id).kept).toEqual([{ ...before, databases: ['my_shop'] }])
      await expect(services.delete(i.id, 'x')).rejects.toMatchObject({ code: 'INVALID' })
      await services.attach('my-shop', { service, line, dedicated: false, database: 'my_shop' })
      await services.startProject('my-shop')
      expect(await query(i, 'my-shop', 'SELECT count(*) FROM t')).toBe('2')
      const { instances } = await services.refresh()
      expect(instances[0]!.databases).toEqual([{ name: 'blog', project: 'blog' }, { name: 'my_shop', project: 'my-shop' }])
      expect(instances[0]!.size).toBeGreaterThan(1e6)

      await services.dropDatabase(i.id, 'blog')
      await expect(query(i, 'blog', 'SELECT 1', 'blog')).rejects.toThrow()
      await services.detach('blog', i.id, [])
      await services.detach('my-shop', i.id, ['my_shop'])
      await services.delete(i.id, state(i.id)!.line ? `${{ mysql: 'MySQL', mariadb: 'MariaDB', postgresql: 'PostgreSQL' }[service]} ${line}` : '')
      expect(core.instances.all()).toEqual([])
    })
  }

  it.skipIf(!has('mysql', '8.4'))('MySQL 8.4 gives the old login method to a project with PHP 7.3', { timeout: 120_000 }, async () => {
    await add('old')
    await core.projects.update('old', { mode: 'php', php: { line: '7.3', workers: 1 } })
    await expect(services.attach('old', { service: 'mysql', line: '9.7', dedicated: false })).rejects.toThrow('Use MySQL 8.4')
    const i = await services.attach('old', { service: 'mysql', line: '8.4', dedicated: true })
    expect(i.id).toBe('mysql-8.4-old')
    await services.startProject('old')
    const plugin = () => query(i, 'old', 'SHOW CREATE USER CURRENT_USER()').then((text) => /IDENTIFIED WITH '(\w+)'/.exec(text)?.[1])
    expect(await plugin()).toBe('mysql_native_password')
    await core.projects.update('old', { php: { line: '8.4' } })
    await services.startProject('old')
    expect(await plugin()).toBe('caching_sha2_password')
  })

  for (const [service, from, to] of [['mysql', '8.4', '9.7'], ['mariadb', '10.11', '12.3'], ['postgresql', '15', '19'], ['postgresql', '19', '15']] as const) {
    it.skipIf(!has(service, from) || !has(service, to))(`moves databases from ${service} ${from} to ${to} (SVC-33)`, { timeout: 180_000 }, async () => {
      await add('shop')
      const old = await services.attach('shop', { service, line: from, dedicated: true })
      await services.startProject('shop')
      await services.addDatabase('shop', old.id, 'shop_test')
      await query(old, 'shop', "CREATE TABLE t (id int PRIMARY KEY, name varchar(20)); INSERT INTO t VALUES (1, 'Caffè €'), (2, 'b')")
      await query(old, 'shop', "CREATE VIEW v AS SELECT name FROM t WHERE id = 1")
      await query(old, 'shop', 'CREATE TABLE a (id int)', 'shop_test')
      const i = await services.move('shop', old.id, { line: to, dedicated: false })
      expect(await query(i, 'shop', 'SELECT name FROM v')).toBe('Caffè €')
      expect(await query(i, 'shop', 'SELECT count(*) FROM a', 'shop_test')).toBe('0')
      await query(i, 'shop', 'INSERT INTO t VALUES (3, 3)')
      await until(old.id, 'stopped')

      // The copy did not change, and it is usable.
      await services.useCopy('shop', i.id, old.id)
      await services.startProject('shop')
      expect(await query(old, 'shop', 'SELECT count(*) FROM t')).toBe('2')
      await services.useCopy('shop', old.id, i.id)
      await services.deleteCopy('shop', i.id, old.id)
      expect(core.instances.all().map((x) => x.id)).toEqual([i.id])
      await services.startProject('shop')
      expect(await query(i, 'shop', 'SELECT count(*) FROM t')).toBe('3')
    })
  }

  // The catalog has one build for each line, so the new build is a copy with the next revision.
  for (const [service, line] of [['mysql', '8.4'], ['mariadb', '11.8'], ['postgresql', '17']] as const) {
    it.skipIf(!has(service, line))(`${service} ${line} keeps its data when a new build replaces the build (RT-3, RT-4)`, { timeout: 120_000 }, async () => {
      const { path, ...record } = all.newest(service, line)!
      const folder = join(dir, 'data', 'builds', basename(dirname(path)))
      const install = async (revision: number) => {
        const to = join(folder, exactBuild({ ...record, revision }))
        await cp(path, to, { recursive: true, verbatimSymlinks: true })
        await writeFile(join(to, 'build.json'), JSON.stringify({ ...record, revision }))
        await builds.scan()
        return to
      }
      await stopCompanion()
      builds = new InstalledBuilds(dirname(folder))
      const old = await install(record.revision)
      await open()
      await add('shop')
      const i = await services.attach('shop', { service, line, dedicated: false })
      await services.startProject('shop')
      await query(i, 'shop', "CREATE TABLE t (id int, name varchar(20)); INSERT INTO t VALUES (1, 'Caffè €'), (2, 'b')")

      await install(record.revision + 1)
      await services.updated(service, line)
      await until(i.id, 'running')
      // Windows refuses this while a program of the build runs.
      await rm(old, { recursive: true, maxRetries: 5 })
      expect(await query(i, 'shop', 'SELECT name FROM t WHERE id = 1')).toBe('Caffè €')
      await query(i, 'shop', "INSERT INTO t VALUES (3, 'c')")
      await services.restart(i.id)
      expect(await query(i, 'shop', 'SELECT count(*) FROM t')).toBe('3')
      expect(state(i.id)).toMatchObject({ state: 'running', detail: null })
    })
  }

  it.skipIf(!has('mariadb', '11.8'))('keeps the data after the end of the app and after a kill', { timeout: 120_000 }, async () => {
    await add('shop')
    const i = await services.attach('shop', { service: 'mariadb', line: '11.8', dedicated: false })
    await services.startProject('shop')
    await query(i, 'shop', 'CREATE TABLE t (id int)')
    await query(i, 'shop', 'INSERT INTO t VALUES (1)')
    await stopCompanion()
    await open()
    expect(state(i.id)?.state).toBe('stopped')
    await services.startProject('shop')
    await query(i, 'shop', 'INSERT INTO t VALUES (2)')
    const pid = Number(await readFile(join(core.data.instanceRun(i.id), 'server.pid'), 'utf8'))
    process.kill(pid, 'SIGKILL')
    await until(i.id, 'starting')
    await until(i.id, 'running')
    expect(await query(i, 'shop', 'SELECT count(*) FROM t')).toBe('2')
  })

  it.skipIf(!has('postgresql', '17'))('imports a file in the format of pg_dump, and a file with an old owner', { timeout: 120_000 }, async () => {
    await add('shop')
    const i = await services.attach('shop', { service: 'postgresql', line: '17', dedicated: false })
    await services.startProject('shop')
    const sql = ['\\connect other', 'CREATE TABLE t (name text);', 'ALTER TABLE public.t OWNER TO somebody;', 'COPY public.t (name) FROM stdin;', 'GRANT ALL ON x TO y;', '\\\\', '\\.', 'GRANT ALL ON public.t TO somebody;', '']
    await writeFile(join(dir, 'x.sql.gz'), gzipSync(sql.join('\n')))
    await services.importFile(i.id, 'shop', join(dir, 'x.sql.gz'))
    expect(await query(i, 'shop', 'SELECT name FROM t')).toBe('GRANT ALL ON x TO y;\n\\')
    await writeFile(join(dir, 'evil.sql'), `SELECT 1; \\! touch '${join(dir, 'evil')}'\n`)
    await expect(services.importFile(i.id, 'shop', join(dir, 'evil.sql'))).rejects.toThrow(/restrict/)
    await expect(readFile(join(dir, 'evil'))).rejects.toThrow()

    const { account } = core.projects.get('shop').services[0]!
    const dump = builds.service('postgresql', '17')!.dump!
    await exec(dump, ['-Fc', '-f', join(dir, 'x.dump'), '-h', '127.0.0.1', '-p', String(i.port), '-U', 'shop', 'shop'], { env: { PGPASSWORD: account!.password } })
    await query(i, 'shop', 'DROP TABLE t')
    await services.importFile(i.id, 'shop', join(dir, 'x.dump'))
    expect(await query(i, 'shop', 'SELECT count(*) FROM t')).toBe('2')
  })

  it.skipIf(!has('valkey', '9') || process.platform === 'win32')('Valkey and Mailpit run, and the settings of the user are active after a restart', { timeout: 60_000 }, async () => {
    await add('shop')
    const redis = await services.attach('shop', { service: 'redis', line: '9', dedicated: false })
    const mail = await services.attach('shop', { service: 'mailpit', line: '1', dedicated: false })
    expect([redis.id, mail.id]).toEqual(['redis-shared', 'mailpit'])
    await services.startProject('shop')
    expect(services.parts('shop').map((p) => p.ok)).toEqual([true, true])
    const client = builds.service('valkey', '9')!.client!
    const cli = async (...args: string[]) => (await exec(client, ['-h', '127.0.0.1', '-p', String(core.instances.get(redis.id).port), ...args])).stdout.trim()
    await cli('SET', 'k', 'it works')
    await writeFile(await services.userFile(redis.id), 'maxmemory 77mb\n')
    expect((await services.refresh()).instances.find((x) => x.id === redis.id)?.restart).toBe(true)
    await services.restart(redis.id)
    expect(await cli('CONFIG', 'GET', 'maxmemory')).toContain(String(77 * 1024 * 1024))
    expect(await cli('GET', 'k')).toBe('it works')
    const answer = await fetch(`http://127.0.0.1:${mail.web_port}/api/v1/messages`)
    expect(await answer.json()).toMatchObject({ total: 0 })
    await services.setPort(redis.id, redis.port + 1000)
    await expect.poll(() => cli('GET', 'k').catch(() => ''), { timeout: 20_000 }).toBe('it works')
  })
})
