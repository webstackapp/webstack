import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CatalogResult } from '@shared/rpc/CatalogResult'
import type { DownloadStart } from '@shared/rpc/DownloadStart'
import type { ProjectState } from '@shared/status'
import type { RuntimeLine } from '@shared/runtimes'
import { compareVersions, InstalledBuilds } from '../../src/main/catalog/installed'
import { RuntimeManager } from '../../src/main/catalog/runtimes'
import { openCore, type Core } from '../../src/main/core'
import { NO_INSTANCES, NO_SHIMS } from '../helpers/companion'
import { DataFolder } from '../../src/main/storage/data-folder'

let dir: string
let core: Core
/** The builds at the last call of `buildsChanged`. */
let seen: number
let builds: InstalledBuilds

/** Newest build of each line, by `<package> <line>`. */
let offered: Record<string, string>
let expired: boolean
/** The app version in the catalog. */
let released: { version: string; page: string } | null
/** Installed version of the system dependency. Undefined: the system has none. */
let runtime: string | null | undefined

const KINDS: Record<string, string> = { php: 'runtime', nginx: 'server', apache: 'server', caddy: 'server', certutil: 'tool', node: 'runtime', composer: 'tool', pnpm: 'tool', yarn: 'tool' }

const needs = (min_version: string | null): { id: string; min_version: string | null }[] => (runtime === undefined ? [] : [{ id: 'vc', min_version }])

async function installed(pkg: string, line: string, version: string, more: object = {}): Promise<void> {
  const path = join(core.data.builds, pkg, `${version}-1`)
  await mkdir(path, { recursive: true })
  const base = pkg === 'php' ? { php: 'php', ext_dir: 'ext' } : { server: pkg, ...(pkg === 'apache' ? { modules: 'mods' } : {}) }
  const layout = { ...base, ...more }
  await writeFile(
    join(path, 'build.json'),
    JSON.stringify({ package: pkg, name: pkg, kind: KINDS[pkg], line, version, revision: 1, size: 5, layout, extensions: [], requires: pkg === 'php' ? needs(null) : [] }),
  )
  await builds.scan()
}

class CatalogCompanion extends EventEmitter {
  readonly calls: string[] = []
  /** Builds that a process uses. */
  readonly inUse = new Set<string>()

  async call<T>(method: string, params?: unknown): Promise<T> {
    if (method === 'catalog.refresh') return this.catalog() as T
    if (method === 'sysdep.check') return { version: runtime } as T
    if (method === 'sysdep.install') this.calls.push(method)
    const p = params as DownloadStart
    if (method !== 'sysdep.install') this.calls.push([method, p.package, p.version].filter(Boolean).join(' '))
    if (method === 'build.remove') {
      if (this.inUse.has(p.version)) throw new Error('BUILD_IN_USE')
      await rm(join(core.data.builds, p.package, `${p.version}-1`), { recursive: true })
    }
    return {} as T
  }

  private catalog(): CatalogResult {
    const packages = Object.entries(KINDS).map(([id, kind]) => ({
      id, kind, name: id, licence: null, hosting: null,
      lines: Object.entries(offered).filter(([key]) => key.startsWith(`${id} `)).map(([key, version]) => ({
        line: key.split(' ')[1]!, eol: null, status: 'active', reason: null,
        builds: [{
          version, revision: 1, date: null, requires: id === 'php' ? needs(null) : id === 'nginx' ? needs('14.50') : [], extensions: [], layout: null, licences: [], notices: null, source: null,
          artifacts: [{ role: 'main', url: '', mirrors: [], size: 100, unpacked_size: 400, sha256: '', format: 'zip' as const, strip: 0, target: '.' }],
        }],
      })),
    })).filter((p) => p.lines.length > 0)
    const catalog = { schema: 1, platform: 'linux-x64', sequence: 1, generated: '', expires: '', min_app: null, app: released, revoked_keys: [], packages,
      sysdeps: runtime === undefined ? [] : [{
        id: 'vc', name: 'Visual C++', check: { files: [], min_file_version: '14.44' },
        install: { url: '', verify: { authenticode_subject: '' }, args: [] },
      }],
    }
    return { catalog, from_cache: false, fetched_at: '2026-12-01T00:00:00Z', expired }
  }

  /** The current download ends. */
  async finish(manager: RuntimeManager, error?: { code: 'CANCELLED' | 'DOWNLOAD_FAILED'; message: string }): Promise<void> {
    const d = manager.downloads().find((x) => x.state === 'running')!
    if (!error && d.line) await installed(d.package, d.line, d.version)
    this.emit('event', 'task.done', {
      task: d.id, ok: !error, ...(error ? { error: { code: -32000, message: error.message, data: { code: error.code } } } : {}),
    })
  }
}

let companion: CatalogCompanion
let manager: RuntimeManager
let running: Set<string>
let applied: string[]
let told: string[]
let free: number
const restart = vi.fn(() => Promise.resolve())

const states = (): string[] => manager.downloads().map((d) => `${d.package} ${d.version} ${d.state}`.replace('  ', ' '))
const line = (pkg: string, name: string): RuntimeLine => manager.view().packages.find((p) => p.id === pkg)!.lines.find((l) => l.line === name)!
const started = (what: string): Promise<void> => vi.waitFor(() => expect(companion.calls).toContain(`download.start ${what}`))

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-cat-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  builds = new InstalledBuilds(core.data.builds)
  offered = { 'php 8.3': '8.3.10', 'php 8.4': '8.4.1', 'nginx 1.28': '1.28.2', 'nginx 1.30': '1.30.0', 'caddy 2': '2.11.9' }
  expired = false
  released = null
  runtime = undefined
  companion = new CatalogCompanion()
  running = new Set()
  applied = []
  told = []
  free = 1e9
  seen = 0
  restart.mockClear()
  manager = new RuntimeManager({
    version: '0.2.0',
    ...core, services: { ...NO_INSTANCES, buildsChanged: () => void (seen = builds.all().length) }, companion, builds, shims: NO_SHIMS,
    runner: {
      status: (id) => ({ id, state: (running.has(id) ? 'running' : 'stopped') as ProjectState, parts: [], commands: [], problem: null, config_error: null, applying: false }),
      apply: (id) => Promise.resolve(void applied.push(id)),
      found: (id) => void told.push(id),
      on: () => undefined,
    },
    router: { restart },
    freeSpace: () => Promise.resolve(free),
  })
  await manager.check()
  for (const [name, php_line] of [['shop', '8.3'], ['blog', '8.4']] as const) {
    const root = join(dir, name)
    await mkdir(root)
    await core.projects.create({ name, root, mode: 'php', php_line })
  }
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('finds the Apache modules', async () => {
  expect(builds.apache()).toBeNull()
  await installed('apache', '2.4', '2.4.66')
  const path = join(core.data.builds, 'apache/2.4.66-1')
  expect(builds.apache()).toEqual({ path, version: '2.4.66', exe: join(path, 'apache'), modules: join(path, 'mods') })
})

describe('RuntimeManager', () => {
  it('installs a tool of the app and waits for it', async () => {
    offered['certutil 3'] = '3.110'
    await manager.check()
    const first = manager.installTool('certutil')
    const second = manager.installTool('certutil')
    await started('certutil 3.110')
    await companion.finish(manager)
    await Promise.all([first, second])
    expect(builds.newest('certutil')?.version).toBe('3.110')
    companion.calls.length = 0
    await manager.installTool('certutil')
    expect(companion.calls).toEqual([])
  })

  it('installs the builds of a project and waits for all of them (PRJ-15)', async () => {
    const all = manager.installForAndWait('shop')
    for (const build of ['caddy 2.11.9', 'nginx 1.30.0', 'php 8.3.10']) {
      await started(build)
      await companion.finish(manager)
    }
    await all
    expect(builds.all()).toHaveLength(3)
    // The services show if their program is installed.
    expect(seen).toBe(3)
    await manager.installForAndWait('shop')
    expect(states()).toHaveLength(3)
    const failed = expect(manager.installForAndWait('blog')).rejects.toMatchObject({ code: 'COMPANION' })
    await started('php 8.4.1')
    await companion.finish(manager, { code: 'DOWNLOAD_FAILED', message: 'no network' })
    await failed
  })

  it('says why it cannot install a tool', async () => {
    await expect(manager.installTool('certutil')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    offered['certutil 3'] = '3.110'
    await manager.check()
    for (const [code, error] of [['DOWNLOAD_FAILED', 'COMPANION'], ['CANCELLED', 'CANCELLED']] as const) {
      companion.calls.length = 0
      const failed = expect(manager.installTool('certutil')).rejects.toMatchObject({ code: error })
      await started('certutil 3.110')
      await companion.finish(manager, { code, message: 'no' })
      await failed
    }
  })

  it('gives the version of the app only if it is newer (UPD-1)', async () => {
    const page = 'https://example.test'
    const newer = async (version: string): Promise<string | null> => {
      released = { version, page }
      await manager.check()
      return manager.view().app?.version ?? null
    }
    expect([await newer('0.10.0'), await newer('0.2.0'), await newer('0.1.9'), await newer('0.2.0-beta.1'), await newer('new')]).toEqual(['0.10.0', null, null, null, null])
  })

  it('compares versions by number', () => {
    expect(['8.3.9', '8.3.10', '8.3.0', '10.0', '9.9'].sort(compareVersions)).toEqual(['8.3.0', '8.3.9', '8.3.10', '9.9', '10.0'])
  })

  it('updates a line, restarts only the running projects that use it, and removes the old build (RT-4)', async () => {
    await installed('php', '8.3', '8.3.9')
    await installed('php', '8.4', '8.4.1')
    running.add('shop').add('blog')
    expect(line('php', '8.3')).toMatchObject({ update: true, used_by: ['shop'], restarts: ['shop'] })
    expect(line('php', '8.4')).toMatchObject({ update: false, used_by: ['blog'], restarts: [] })
    manager.install('php', '8.3')
    manager.install('php', '8.3')
    await started('php 8.3.10')
    expect(states()).toEqual(['php 8.3.10 running'])
    await companion.finish(manager)
    await vi.waitFor(() => expect(companion.calls).toContain('build.remove php 8.3.9'))
    expect(applied).toEqual(['shop'])
    expect(told).toContain('shop')
    expect(told).not.toContain('blog')
    await vi.waitFor(() => expect(builds.all().map((b) => b.version)).toEqual(['8.4.1', '8.3.10']))
    expect(states()).toEqual(['php 8.3.10 done'])
  })

  it('keeps an old build that a project pins or a process uses', async () => {
    await installed('php', '8.3', '8.3.8')
    await installed('php', '8.3', '8.3.9')
    await core.projects.update('shop', { php: { build: '8.3.8-1' } })
    companion.inUse.add('8.3.9')
    expect(builds.php('8.3', '8.3.8-1')?.version).toBe('8.3.8')
    expect(builds.php('8.3', '8.3.7-1')).toBeNull()
    manager.install('php', '8.3')
    await started('php 8.3.10')
    await companion.finish(manager)
    await vi.waitFor(() => expect(companion.calls.filter((c) => c.startsWith('build.remove'))).toEqual(['build.remove php 8.3.9']))
    expect(builds.all()).toHaveLength(3)
  })

  it('uses the newest installed line of a server for all projects', async () => {
    await installed('nginx', '1.28', '1.28.2')
    running.add('shop')
    expect(line('nginx', '1.28').used_by).toEqual(['blog', 'shop'])
    expect(line('nginx', '1.30')).toMatchObject({ used_by: [], restarts: ['shop'] })
    await installed('nginx', '1.30', '1.30.0')
    expect(line('nginx', '1.28')).toMatchObject({ used_by: [], restarts: [] })
    await manager.uninstall('nginx', '1.28')
    expect(builds.all().map((b) => b.version)).toEqual(['1.30.0'])
  })

  it('refuses to uninstall the default PHP line (RT-3)', async () => {
    await core.projects.remove('blog')
    await installed('php', '8.4', '8.4.1')
    await core.settings.update({ defaults: { php_line: '8.4' } })
    await expect(manager.uninstall('php', '8.4')).rejects.toMatchObject({ code: 'IN_USE' })
    await core.settings.update({ defaults: { php_line: null } })
    await manager.uninstall('php', '8.4')
    expect(builds.all()).toEqual([])
  })

  it('downloads one build at a time, and a failure does not stop the next one', async () => {
    manager.installFor('shop')
    expect(states()).toEqual(['caddy 2.11.9 waiting', 'nginx 1.30.0 waiting', 'php 8.3.10 waiting'].map((s, i) => (i ? s : s.replace('waiting', 'running'))))
    await started('caddy 2.11.9')
    await companion.finish(manager)
    await started('nginx 1.30.0')
    expect(restart).toHaveBeenCalledOnce()
    await companion.finish(manager, { code: 'DOWNLOAD_FAILED', message: 'no network' })
    await started('php 8.3.10')
    await manager.cancel(manager.downloads()[2]!.id)
    expect(companion.calls.at(-1)).toBe('task.cancel')
    await companion.finish(manager, { code: 'CANCELLED', message: 'cancelled' })
    await vi.waitFor(() => expect(states()).toEqual(['caddy 2.11.9 done', 'nginx 1.30.0 failed']))
    expect(manager.downloads()[1]!.error).toBe('no network')

    manager.retry(manager.downloads()[1]!.id)
    manager.install('php', '8.4')
    await manager.cancel(manager.downloads().at(-1)!.id)
    expect(states()).toEqual(['caddy 2.11.9 done', 'nginx 1.30.0 running'])
    await vi.waitFor(() => expect(companion.calls.at(-1)).toBe('download.start nginx 1.30.0'))
    companion.emit('exit')
    await vi.waitFor(() => expect(states()).toEqual(['caddy 2.11.9 done', 'nginx 1.30.0 failed']))
    expect(manager.downloads()[1]!.error).toBe('The companion stopped.')
  })

  it('needs a confirmation when the catalog has expired', async () => {
    expired = true
    await manager.check()
    expect(() => manager.install('php', '8.3')).toThrowError(expect.objectContaining({ code: 'CATALOG_EXPIRED' }))
    expect(() => manager.installFor('shop')).toThrowError(expect.objectContaining({ code: 'CATALOG_EXPIRED' }))
    expect(states()).toEqual([])
    manager.install('php', '8.3', { allow_expired: true })
    await started('php 8.3.10')
  })

  it('does not start a download that has no room on the disk, or a build that is not in the catalog', async () => {
    free = 400
    manager.install('php', '8.3')
    await vi.waitFor(() => expect(states()).toEqual(['php 8.3.10 failed']))
    expect(manager.downloads()[0]!.error).toContain('free space')
    expect(companion.calls).toEqual([])
    expect(() => manager.install('php', '5.6')).toThrowError('php 5.6 is not available.')
  })

  it('installs Node, the package manager and Composer of a project', async () => {
    Object.assign(offered, { 'node 20': '20.19.0', 'node 24': '24.1.0', 'pnpm 10': '10.28.0', 'pnpm 11': '11.2.0' })
    await manager.check()
    await core.projects.update('shop', { node: { line: '20', pm: 'pnpm', pm_line: null } })
    // Composer is not in this catalog.
    manager.installFor('shop')
    expect(states()).toEqual(['caddy 2.11.9 running', 'nginx 1.30.0 waiting', 'php 8.3.10 waiting', 'node 20.19.0 waiting', 'pnpm 10.28.0 waiting'])
    for (const d of manager.downloads()) {
      await started(`${d.package} ${d.version}`)
      await companion.finish(manager)
    }
    await vi.waitFor(() => expect(manager.downloads().at(-1)!.state).toBe('done'))

    offered['composer 2'] = '2.11.4'
    offered['yarn 4'] = '4.9.0'
    offered['composer 2.2'] = '2.2.34'
    await manager.check()
    manager.installFor('shop')
    expect(states().at(-1)).toBe('composer 2.11.4 running')

    // Only a command needs these.
    await core.projects.update('blog', { mode: 'proxy', node: { line: '24', pm: 'npm', pm_line: null }, commands: [{ id: 'dev', name: 'dev', kind: 'task', cmd: 'yarn dev' }, { id: 'php', name: 'php', kind: 'task', cmd: 'php x' }] })
    manager.installFor('blog')
    expect(states().filter((s) => s.endsWith('waiting'))).toEqual(['php 8.4.1 waiting', 'node 24.1.0 waiting', 'yarn 4.9.0 waiting'])
    expect(line('node', '20').used_by).toEqual(['shop'])
    expect(line('pnpm', '10').used_by).toEqual(['shop'])
    expect(line('pnpm', '11').used_by).toEqual([])
    await expect(manager.uninstall('pnpm', '10')).rejects.toMatchObject({ code: 'IN_USE' })
    await core.projects.update('shop', { node: null })
    await manager.uninstall('pnpm', '10')
    await core.settings.update({ defaults: { node_line: '20' } })
    await expect(manager.uninstall('node', '20')).rejects.toMatchObject({ code: 'IN_USE' })
  })

  it('does not install a package manager that does not work with the Node line', async () => {
    Object.assign(offered, { 'node 16': '16.20.2', 'pnpm 10': '10.28.0' })
    await manager.check()
    await core.projects.update('shop', { node: { line: '16', pm: 'pnpm', pm_line: null } })
    expect(() => manager.installFor('shop')).toThrowError('The catalog has no pnpm for Node 16.')
    // The user can still select one.
    await core.projects.update('shop', { node: { pm_line: '10' } })
    expect(() => manager.installFor('shop')).not.toThrow()
  })

  it('installs a system dependency only when the user agrees (PLT-4)', async () => {
    runtime = null
    await manager.check()
    expect(manager.view().sysdeps).toEqual([{ id: 'vc', name: 'Visual C++', version: null, minimum: '14.44', ok: false, needed_by: [] }])
    expect(line('php', '8.3').needs).toEqual(['Visual C++'])
    expect(line('caddy', '2').needs).toEqual([])
    expect(() => manager.install('php', '8.3')).toThrowError(expect.objectContaining({ code: 'SYSDEP_MISSING' }))
    expect(states()).toEqual([])

    manager.install('php', '8.3', { sysdeps: true })
    expect(states()).toEqual(['vc running', 'php 8.3.10 waiting'])
    await vi.waitFor(() => expect(companion.calls).toEqual(['sysdep.install']))
    runtime = '14.44.35211.0'
    await companion.finish(manager)
    await started('php 8.3.10')
    await companion.finish(manager)
    await vi.waitFor(() => expect(states()).toEqual(['vc done', 'php 8.3.10 done']))
    expect(manager.view().sysdeps[0]).toMatchObject({ version: '14.44.35211.0', ok: true, needed_by: ['php'] })
    expect(line('php', '8.4').needs).toEqual([])
    // This server needs a newer version than PHP.
    expect(line('nginx', '1.30').needs).toEqual(['Visual C++'])
  })

  it('downloads the build when the user refuses the system dependency, and tells when a restart is necessary', async () => {
    runtime = '14.29.1.0'
    await manager.check()
    manager.install('php', '8.3', { sysdeps: true })
    await vi.waitFor(() => expect(companion.calls).toEqual(['sysdep.install']))
    await companion.finish(manager, { code: 'CANCELLED', message: 'cancelled' })
    await started('php 8.3.10')
    await companion.finish(manager)
    await vi.waitFor(() => expect(states()).toEqual(['vc failed', 'php 8.3.10 done']))
    expect(manager.downloads()[0]!.error).toContain('You closed the dialog')
    expect(manager.view().sysdeps[0]).toMatchObject({ version: '14.29.1.0', ok: false, needed_by: ['php'] })

    manager.installSysdep('vc')
    await vi.waitFor(() => expect(companion.calls.at(-1)).toBe('sysdep.install'))
    await companion.finish(manager)
    await vi.waitFor(() => expect(states()).toEqual(['php 8.3.10 done', 'vc failed']))
    expect(manager.downloads()[1]!.error).toContain('Restart the computer')
    manager.retry(manager.downloads()[1]!.id)
    expect(states()).toEqual(['php 8.3.10 done', 'vc running'])
  })

  it('gives the CA bundle and the OpenSSL settings of a PHP build, and the newest certutil', async () => {
    await installed('php', '8.3', '8.3.9', { cafile: 'share/cacert.pem', openssl_conf: 'share/openssl.cnf' })
    await installed('php', '8.4', '8.4.1', { cafile: null })
    expect(builds.php('8.3', null)?.cafile).toBe(join(core.data.builds, 'php', '8.3.9-1', 'share', 'cacert.pem'))
    expect(builds.php('8.3', null)?.opensslConf).toBe(join(core.data.builds, 'php', '8.3.9-1', 'share', 'openssl.cnf'))
    expect(builds.php('8.4', null)).not.toHaveProperty('cafile')
    expect(builds.certutil()).toBeNull()
    await installed('certutil', '3', '3.99', { certutil: 'bin/certutil' })
    await installed('certutil', '3', '3.118', { certutil: 'bin/certutil' })
    expect(builds.certutil()).toBe(join(core.data.builds, 'certutil', '3.118-1', 'bin', 'certutil'))
  })

  it('ignores a folder with no valid build.json', async () => {
    const error = vi.spyOn(console, 'error').mockReturnValue()
    await installed('php', '8.3', '8.3.9')
    await mkdir(join(core.data.builds, 'php', '8.3.8-1'))
    const outside = join(core.data.builds, 'php', '8.3.11-1')
    await mkdir(outside)
    const text = JSON.stringify({ ...builds.all()[0], version: '8.3.11', layout: { php: '../../evil', ext_dir: 'ext' } })
    await writeFile(join(outside, 'build.json'), text)
    await builds.scan()
    expect(builds.all().map((b) => b.version)).toEqual(['8.3.9'])
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })
})
