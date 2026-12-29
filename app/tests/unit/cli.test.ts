import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppError } from '@shared/result'
import type { ProjectState, ProjectStatus } from '@shared/status'
import { NO_BUILDS } from '../../src/main/builds'
import { CommandLine } from '../../src/main/cli'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { Environments } from '../../src/main/runtime/environment'
import { Shims } from '../../src/main/shims/shims'
import { DataFolder } from '../../src/main/storage/data-folder'
import { NO_CLIENTS } from '../helpers/companion'
import { COMPANION } from '../helpers/programs'

const windows = process.platform === 'win32'
const LONG = 'a-folder-with-a-long-name-'.repeat(4)

// Windows checks each new program at its first start, which can need seconds.
describe.skipIf(!COMPANION)('the webstack command (CLI-20)', { timeout: 30_000 }, () => {
  let dir: string
  let core: Core
  let companion: CompanionClient
  let states: Record<string, ProjectState>
  let opened: string[]

  async function start(data: string): Promise<void> {
    core = await openCore(new DataFolder(join(dir, data)))
    for (const name of ['shop', 'blog']) {
      await mkdir(join(dir, name, 'src'), { recursive: true })
      await core.projects.create({ name: name === 'shop' ? 'My Shop' : 'Blog', root: join(dir, name), mode: 'php', php_line: '8.3' })
    }
    companion = new CompanionClient(COMPANION!, ['supervise', '--data', core.data.path])
    companion.start()
    states = { 'my-shop': 'stopped', blog: 'stopped' }
    opened = []
    const routes = { ports: () => ({ http: 80, https: 8443 }) }
    const status = (id: string): ProjectStatus => ({
      id, state: states[id]!, parts: states[id] === 'running' ? [{ id: 'x', name: 'PHP 8.3', ok: true, detail: null }] : [], commands: [], problem: null, config_error: null, applying: false,
    })
    const set = (id: string, state: ProjectState): Promise<void> => Promise.resolve(void (states[id] = state))
    const commandLine = new CommandLine({
      companion, projects: core.projects, routes, open: (id) => Promise.resolve(opened.push(id)),
      runner: { status, start: (id) => (id === 'blog' ? Promise.reject(new AppError('BUILD_MISSING', 'PHP 8.3 is not installed.')) : set(id, 'running')), stop: (id) => set(id, 'stopped'), restart: (id) => set(id, 'degraded') },
    })
    await commandLine.listen()
    const environments = new Environments({ clients: () => NO_CLIENTS, data: core.data, builds: NO_BUILDS, platform: process.platform, mail: () => null as never, trust: () => Promise.resolve({ cafile: null, env: {} }), routes })
    await new Shims({ ...core, builds: { lines: () => [], node: () => null }, environments, companion: COMPANION! }).start()
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws cli-')))
  })
  afterEach(async () => {
    await companion.stop()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  const run = (folder: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(core.data.companion, args, { cwd: join(dir, folder) }, (e, stdout, stderr) => resolve({ code: e ? Number(e.code) : 0, stdout, stderr: stderr.trim() }))
    })

  it('controls the projects of the app', async () => {
    await start('data')
    const running = 'My Shop: running\n  https://my-shop.test:8443/\n  PHP 8.3: running\n'
    expect(await run('.', 'start', 'my shop')).toEqual({ code: 0, stdout: running, stderr: '' })
    expect((await run('shop/src', 'status')).stdout).toBe(running)
    expect(await run('.', 'start', 'blog')).toEqual({ code: 1, stdout: '', stderr: 'PHP 8.3 is not installed.' })
    expect((await run('shop', 'restart')).code).toBe(1)
    expect(await run('shop', 'stop')).toEqual({ code: 0, stdout: 'My Shop: stopped\n', stderr: '' })
    expect((await run('blog', 'open')).code).toBe(0)
    expect(opened).toEqual(['blog'])
    const list = (await run('.', 'list')).stdout.split('\n')
    expect(list[0]).toMatch(/^PROJECT +NAME +STATE +ADDRESS +FOLDER$/)
    expect(list[1]).toMatch(/^blog +Blog +stopped +https:\/\/blog\.test/)
    if (!windows) expect((await stat(join(core.data.run, 'core.sock'))).mode & 0o777).toBe(0o600)
  })

  it('says what is wrong', async () => {
    await start('data')
    expect(await run('.', 'status')).toMatchObject({ code: 1, stderr: expect.stringContaining('This folder is not in a project') as string })
    expect(await run('.', 'start', 'nope')).toMatchObject({ code: 1, stderr: expect.stringContaining('no project "nope"') as string })
    for (const args of [['nope'], ['start', 'a', 'b'], ['which']]) expect((await run('.', ...args)).code).toBe(2)
    expect((await run('.')).stdout).toContain('Usage: webstack')
    await core.projects.remove('blog')
    // The file with the projects can be older than the app, so the message can be one of two.
    expect((await run('.', 'status', 'blog')).code).toBe(1)
  })

  it('lists projects and finds programs without the app (CLI-21)', async () => {
    await start('data')
    await companion.stop()
    for (const name of ['status', 'start', 'stop', 'restart', 'open']) expect(await run('shop', name)).toEqual({ code: 3, stdout: '', stderr: 'Webstack is not running. Start the app.' })
    const list = await run('.', 'list')
    expect(list.code).toBe(0)
    expect(list.stdout).toMatch(/^PROJECT +NAME +ADDRESS +FOLDER\n/)
    expect(await run('shop', 'which', 'php')).toMatchObject({ code: 127, stderr: expect.stringContaining('PHP 8.3 is not installed') as string })
  })

  // A path of a socket has a maximum length.
  it.skipIf(windows)('works in a data folder with a long path', async () => {
    await start(LONG)
    expect((await run('shop', 'status')).code).toBe(0)
  })

  it.skipIf(windows)('works through a link', async () => {
    await start('data')
    await symlink(core.data.companion, join(dir, 'webstack'))
    const code = await new Promise((resolve) => execFile(join(dir, 'webstack'), ['status', 'blog'], (e) => resolve(e?.code ?? 0)))
    expect(code).toBe(0)
  })
})
