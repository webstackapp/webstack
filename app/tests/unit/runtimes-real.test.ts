// The runtime manager with the real companion and a signed test catalog.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeLine } from '@shared/runtimes'
import { InstalledBuilds } from '../../src/main/catalog/installed'
import { RuntimeManager } from '../../src/main/catalog/runtimes'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { DataFolder } from '../../src/main/storage/data-folder'
import { DEBUG_COMPANION, HAS_TEST_CATALOG, TEST_CHILD, TestCatalog, testLines } from '../helpers/catalog'
import { NO_INSTANCES, NO_SHIMS } from '../helpers/companion'

it.runIf(process.env['CI'])('the test programs are there', () => expect(HAS_TEST_CATALOG).toBe(true))

// Windows can scan a new program for some seconds before it starts.
describe.skipIf(!HAS_TEST_CATALOG)('RuntimeManager with the companion', { timeout: 30_000 }, () => {
  let dir: string
  let core: Core
  let catalog: TestCatalog
  let companion: CompanionClient
  let builds: InstalledBuilds
  let runtimes: RuntimeManager
  const router = { restart: vi.fn(() => Promise.resolve()) }

  const start = async (): Promise<void> => {
    Object.assign(process.env, catalog.env)
    builds = new InstalledBuilds(core.data.builds)
    await builds.scan()
    companion = new CompanionClient(DEBUG_COMPANION, ['supervise', '--data', core.data.path])
    const runner = { status: (id: string) => ({ id, state: 'stopped' as const, parts: [], commands: [], problem: null, config_error: null, applying: false }), apply: () => Promise.resolve(), found: () => undefined, on: () => undefined }
    runtimes = new RuntimeManager({ ...core, version: '0.1.0', services: NO_INSTANCES, companion, builds, runner, router, shims: NO_SHIMS })
    companion.start()
    await companion.hello('0.0.0')
    await vi.waitFor(() => expect(runtimes.view().catalog).toMatchObject({ checking: false, fetched_at: expect.any(String) as string }), 10_000)
  }
  const stop = async (): Promise<void> => {
    await companion.stop()
  }
  const idle = (): Promise<void> =>
    vi.waitFor(() => expect(runtimes.downloads().filter((d) => d.state === 'waiting' || d.state === 'running')).toEqual([]), 10_000)
  const line = (pkg: string, name: string): RuntimeLine =>
    runtimes.view().packages.find((p) => p.id === pkg)!.lines.find((l) => l.line === name)!

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws cat-')))
    core = await openCore(new DataFolder(join(dir, 'data')))
    catalog = await TestCatalog.start(dir)
    await catalog.publish(testLines())
    await start()
  })
  afterEach(async () => {
    await stop()
    await catalog.stop()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it('checks the system dependencies (Windows)', async () => {
    const dep = (file: string): unknown => ({
      id: file, name: file, check: { files: [`%SystemRoot%\\System32\\${file}`], min_file_version: '6.0' },
      install: { url: catalog.url, verify: { authenticode_subject: 'Microsoft Corporation' } },
    })
    const log = vi.spyOn(console, 'error').mockReturnValue()
    await catalog.publish(testLines(), { sysdeps: [dep('kernel32.dll'), dep('missing.dll')] })
    await runtimes.check()
    const found = runtimes.view().sysdeps.map((d) => [d.id, d.ok, d.version !== null])
    expect(found).toEqual(process.platform === 'win32' ? [['kernel32.dll', true, true], ['missing.dll', false, false]] : [])
    log.mockRestore()
  })

  it('installs what a project needs, updates it and removes it (RT-3)', async () => {
    const root = join(dir, 'shop')
    await mkdir(root)
    await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3' })
    expect(builds.caddy()).toBeNull()
    runtimes.installFor('shop')
    expect(runtimes.downloads().map((d) => d.package)).toEqual(['caddy', 'nginx', 'php'])
    await idle()
    expect(runtimes.downloads().map((d) => [d.state, d.error])).toEqual([['done', null], ['done', null], ['done', null]])
    expect(router.restart).toHaveBeenCalled()
    const path = join(core.data.builds, 'php', '8.3.1-1')
    expect(builds.php('8.3', null)).toEqual({
      path, version: '8.3.1', php: join(path, 'bin/php'), fpm: join(path, 'sbin/php-fpm'), cgi: null, extDir: join(path, 'lib/ext'),
      extensions: [{ name: 'intl', type: 'php', file: 'lib/ext/intl.so', default: true }],
    })
    expect(builds.nginx()).toMatchObject({ version: '1.30.0', exe: join(core.data.builds, 'nginx/1.30.0-1/bin/nginx') })
    expect(builds.caddy()).toMatchObject({ version: '2.11.9' })
    expect(line('php', '8.3')).toMatchObject({ update: false, used_by: ['Shop'], installed: { version: '8.3.1', size: 'php 8.3.1fpmintl'.length } })

    await catalog.publish(testLines('8.3.10'))
    await runtimes.check()
    expect(line('php', '8.3')).toMatchObject({ update: true, newest: { version: '8.3.10' } })
    runtimes.install('php', '8.3')
    await idle()
    expect(await readFile(builds.php('8.3', null)!.php, 'utf8')).toBe('php 8.3.10')
    // One build per line.
    await vi.waitFor(async () => expect(await readdir(join(core.data.builds, 'php'))).toEqual(['8.3.10-1']))

    await expect(runtimes.uninstall('php', '8.3')).rejects.toMatchObject({ code: 'IN_USE', message: 'These projects use PHP 8.3: Shop.' })
    await expect(runtimes.uninstall('caddy', '2.11')).rejects.toMatchObject({ code: 'IN_USE' })
    await core.projects.remove('shop')
    await runtimes.uninstall('php', '8.3')
    expect(await readdir(join(core.data.builds, 'php'))).toEqual([])
    expect(line('php', '8.3').installed).toBeNull()
  })

  it('reports a wrong hash, and tries again (RT-5)', async () => {
    const lines = testLines()
    lines[0]!.builds[0]!.damaged = true
    await catalog.publish(lines)
    await runtimes.check()
    runtimes.install('php', '8.3')
    await idle()
    expect(runtimes.downloads()).toMatchObject([{ state: 'failed', error: expect.stringContaining('sha256') as string }])
    expect(builds.all()).toEqual([])

    await catalog.publish(testLines())
    await runtimes.check()
    runtimes.retry(runtimes.downloads()[0]!.id)
    await idle()
    expect(runtimes.downloads()).toMatchObject([{ state: 'done' }])
    runtimes.clear()
    expect(runtimes.downloads()).toEqual([])
  })

  it('cancels a download that gets no data, and starts the next one', async () => {
    catalog.hold = 'php-8.3'
    runtimes.install('php', '8.3')
    runtimes.install('nginx', '1.30')
    await vi.waitFor(() => expect(runtimes.downloads()[0]).toMatchObject({ state: 'running' }))
    await runtimes.cancel(runtimes.downloads()[0]!.id)
    await idle()
    expect(runtimes.downloads()).toMatchObject([{ package: 'nginx', state: 'done' }])
  })

  it('works offline with the cached catalog (RT-7)', async () => {
    runtimes.install('nginx', '1.30')
    await idle()
    await stop()
    await catalog.stop()
    await start()
    expect(runtimes.view().catalog.error).toContain('download failed')
    expect(line('nginx', '1.30').installed).toMatchObject({ version: '1.30.0' })
    expect(line('php', '8.3').newest).toMatchObject({ version: '8.3.1' })
  })

  it('does not remove a build that runs', async () => {
    const lines = testLines()
    const child = process.platform === 'win32' ? 'child.exe' : 'child'
    Object.assign(lines[3]!.builds[0]!, { files: { [child]: await readFile(TEST_CHILD) }, layout: { server: child } })
    await catalog.publish(lines)
    await runtimes.check()
    runtimes.install('nginx', '1.30')
    await idle()
    expect(runtimes.downloads()).toMatchObject([{ state: 'done' }])
    await companion.call('proc.start', { id: 'x', group: 'x', argv: [builds.nginx()!.exe, 'sleep:60000'] })
    await expect(runtimes.uninstall('nginx', '1.30')).rejects.toMatchObject({ code: 'COMPANION', message: expect.stringContaining('BUILD_IN_USE') as string })
    expect(builds.nginx()).not.toBeNull()
    const ended = new Promise<void>((r) => companion.on('event', (_m, p: { state?: string }) => p.state === 'exited' && r()))
    await companion.call('proc.stop', { id: 'x' })
    await ended
    await runtimes.uninstall('nginx', '1.30')
    expect(builds.nginx()).toBeNull()
  })
})
