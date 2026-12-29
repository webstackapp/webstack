import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Project } from '@shared/project'
import { openCore, type Core } from '../../src/main/core'
import { DataFolder } from '../../src/main/storage/data-folder'
import { System } from '../../src/main/system/system'
import { FakeCompanion } from '../helpers/companion'

describe('System', () => {
  let dir: string
  let core: Core
  let companion: FakeCompanion
  let system: System
  const add = async (name: string, hosts_mode: Project['hosts_mode'] = 'keep') => {
    await mkdir(join(dir, name), { recursive: true })
    const p = await core.projects.create({ name, root: join(dir, name), mode: 'static' })
    await core.projects.update(p.id, { hosts_mode })
    await system.sync()
  }
  const names = () => companion.hosts.entries.map((e) => e.host)
  const open = async () => {
    core = await openCore(new DataFolder(join(dir, 'data')))
    system = new System({ ...core, companion })
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-sys-')))
    companion = new FakeCompanion()
    companion.helper = true
    await open()
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('keeps the block equal to the hostnames (DOM-11, DOM-12, DOM-16)', async () => {
    await add('shop')
    await add('api', 'remove')
    await add('own', 'off')
    expect(companion.hosts.entries).toEqual([{ host: 'shop.test', v4: true, v6: true }])
    await system.addProject('api')
    expect(names()).toEqual(['api.test', 'shop.test'])
    await system.removeProject('api')
    expect(names()).toEqual(['shop.test'])
    await core.projects.remove('shop')
    await system.sync()
    expect(names()).toEqual([])
    expect(system.status().hosts).toEqual({ state: 'ok', missing: [], detail: null })
  })

  it('writes only a change', async () => {
    await add('shop')
    companion.take()
    await Promise.all([system.sync(), system.sync(), system.addProject('shop')])
    expect(companion.take()).toEqual(['hosts.read'])
  })

  it('finds a change by something else, and repairs it only on request (DOM-14)', async () => {
    await add('shop')
    companion.hosts = { entries: [], block_ok: true }
    // Also after a restart of the app.
    await open()
    await system.refresh()
    expect(system.status().hosts).toEqual({ state: 'changed', missing: ['shop.test'], detail: null })
    expect(names()).toEqual([])
    await system.sync(true)
    expect(system.status().hosts.state).toBe('ok')
    expect(names()).toEqual(['shop.test'])
    companion.hosts = { ...companion.hosts, block_ok: false }
    await system.addProject('shop')
    expect(system.status().hosts).toEqual({ state: 'changed', missing: [], detail: null })
  })

  it('does not blame a different program when the helper is gone (DOM-14)', async () => {
    await add('shop')
    // The package was removed and installed again, or a different user has the helper now.
    companion.helper = false
    companion.hosts = { entries: [], block_ok: true }
    await open()
    await system.refresh()
    expect(system.status().hosts).toEqual({ state: 'denied', missing: ['shop.test'], detail: null })
    await system.install()
    expect(system.status().hosts.state).toBe('ok')
    expect(names()).toEqual(['shop.test'])
  })

  it('shows a hostname that Windows does not find, until it does (DOM-15)', async () => {
    companion.unknownNames = true
    await add('shop')
    const problem = { state: 'failed', missing: [], detail: 'Windows does not find shop.test, although the hosts file has it.' }
    expect(system.status().hosts).toEqual(problem)
    // The file is correct now, but the problem is still there.
    await system.sync()
    expect(system.status().hosts).toEqual(problem)
    await system.sync(true)
    expect(system.status().hosts).toEqual(problem)
    companion.unknownNames = false
    await system.sync()
    expect(system.status().hosts).toEqual({ state: 'ok', missing: [], detail: null })
    companion.take()
    await system.sync()
    expect(companion.take()).toEqual(['hosts.read'])
  })

  it('works without the helper (SYS-5)', async () => {
    companion.helper = false
    await add('shop')
    expect(system.status().hosts).toEqual({ state: 'denied', missing: ['shop.test'], detail: null })
    await core.projects.update('shop', { hostnames: ['shop.localhost'] })
    await system.sync()
    expect(system.status().hosts.state).toBe('ok')

    companion.cancel = true
    await expect(system.install()).rejects.toMatchObject({ code: 'CANCELLED', message: 'Admin rights were not given.' })
    companion.cancel = false
    await system.install()
    expect(names()).toEqual(['shop.localhost'])
    expect(system.status()).toMatchObject({ helper: { responding: true }, hosts: { state: 'ok' } })

    await core.projects.update('shop', { hostnames: ['shop.test'] })
    await system.sync()
    await system.uninstall()
    expect(system.status()).toMatchObject({ helper: { installed: false }, hosts: { state: 'denied', missing: ['shop.test'] } })
  })

  it('writes the hostnames again if the user keeps the permission', async () => {
    await add('shop')
    companion.cancel = true
    await expect(system.uninstall()).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(system.status()).toMatchObject({ helper: { installed: true }, hosts: { state: 'ok' } })
    expect(names()).toEqual(['shop.test'])
  })

  it('has a setting that turns it off (DOM-16)', async () => {
    await add('shop')
    await core.settings.update({ network: { hosts_file: false } })
    await system.sync()
    expect(names()).toEqual([])
    expect(system.status().hosts.state).toBe('off')
    // A block that another data folder wrote stays.
    companion.hosts = { entries: [{ host: 'other.test', v4: true, v6: true }], block_ok: true }
    await system.sync()
    expect(names()).toEqual(['other.test'])
  })

  it('does not touch the block of another data folder before it has a project', async () => {
    companion.hosts = { entries: [{ host: 'other.test', v4: true, v6: true }], block_ok: true }
    await system.refresh()
    expect(names()).toEqual(['other.test'])
    expect(system.status().hosts.state).toBe('ok')
    await add('shop')
    expect(names()).toEqual(['shop.test'])
  })

  it('removes the hostnames of projects that stop with the app', async () => {
    await add('shop')
    await system.addProject('shop')
    expect(system.close()).toBe(false)
    await add('api', 'remove')
    await system.addProject('api')
    await system.close()
    expect(names()).toEqual(['shop.test'])
  })
})
