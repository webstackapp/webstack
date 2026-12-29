import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Account, Instance, ServiceId } from '@shared/service'
import type { ServiceBuild } from '../../src/main/builds'
import { writeChanged } from '../../src/main/runtime/files'
import { clientPrograms, type ClientPrograms } from '../../src/main/services/clients'

const account: Account = { databases: ['shop', 'shop_test'], user: 'shop', password: 'Password1' }
const instance = (id: string, service: ServiceId, port: number): Instance =>
  ({ schema: 1, id, service, line: '8.4', project: null, port, web_port: null, pinned: false, admin_password: 'x', kept: [] })
const build = { version: '8.4.1', client: '/b/client', dump: '/b/dump', restore: '/b/restore' } as ServiceBuild

describe('database programs of a project (SVC-32)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "ws o'k-")))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const make = (instances: Instance[], { platform = 'linux', build: b = build as ServiceBuild | null }: { platform?: NodeJS.Platform; build?: ServiceBuild | null } = {}): ClientPrograms =>
    clientPrograms({
      project: { services: instances.map((i) => ({ instance: i.id, account: i.service === 'redis' || i.service === 'mailpit' ? null : account })) },
      instance: (id) => instances.find((i) => i.id === id) ?? null,
      builds: { service: () => b }, platform, dir,
    })
  const named = (c: ClientPrograms, name: string) => c.programs.find((p) => p.name === name)

  it('gives the address and the first database to each program', () => {
    const c = make([instance('pg', 'postgresql', 5433), instance('redis', 'redis', 6380), instance('mailpit', 'mailpit', 1025)])
    expect(c.programs.map((p) => p.name)).toEqual(['psql', 'pg_dump', 'pg_restore', 'redis-cli'])
    expect(named(c, 'pg_dump')).toEqual({
      name: 'pg_dump', argv: ['/b/dump'], version: '8.4.1',
      env: { PGHOST: '127.0.0.1', PGPORT: '5433', PGUSER: 'shop', PGPASSWORD: 'Password1', PGDATABASE: 'shop' },
    })
    expect(named(c, 'redis-cli')).toMatchObject({ argv: ['/b/client', '-h', '127.0.0.1', '-p', '6380'], env: {} })
    expect(c.files).toEqual({})
  })

  it('uses the first of two services with the same command', () => {
    const c = make([instance('mariadb', 'mariadb', 3307), instance('mysql', 'mysql', 3306)], { platform: 'win32' })
    expect(c.programs.map((p) => p.name)).toEqual(['mysql', 'mariadb', 'mysqldump', 'mariadb-dump'])
    expect(named(c, 'mysql')).toMatchObject({ argv: ['/b/client'], env: { MYSQL_HOME: join(dir, 'mariadb') } })
    expect(c.files[join(dir, 'mariadb', 'my.cnf')]).toContain('port = 3307')
  })

  it('names what is not installed, and ignores a service without its file', () => {
    const c = make([instance('redis', 'redis', 6379)], { build: null })
    expect([...c.missing]).toEqual([['redis-cli', 'Redis-compatible']])
    const gone = clientPrograms({ project: { services: [{ instance: 'x', account }] }, instance: () => null, builds: { service: () => build }, platform: 'linux', dir })
    expect(gone).toEqual({ programs: [], missing: new Map(), files: {} })
  })

  it.skipIf(process.platform === 'win32')('gives MySQL its option file, unless the user selects one', async () => {
    const c = make([instance('mysql', 'mysql', 3306)], { build: { ...build, client: '/bin/echo' } })
    await writeChanged(c.files, 0o600)
    const run = (...args: string[]): string => {
      const [exe, ...first] = named(c, 'mysql')!.argv
      return execFileSync(exe!, [...first, ...args], { encoding: 'utf8' }).trim()
    }
    expect(run('-e', 'SELECT 1')).toBe(`--defaults-file=${join(dir, 'mysql', 'my.cnf')} -e SELECT 1`)
    expect(run()).toBe(`--defaults-file=${join(dir, 'mysql', 'my.cnf')}`)
    expect(run('--no-defaults', '-u', 'root')).toBe('--no-defaults -u root')
  })
})
