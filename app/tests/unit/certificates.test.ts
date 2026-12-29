import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CertIssue } from '@shared/rpc/CertIssue'
import type { ErrorCode } from '@shared/rpc/ErrorCode'
import type { TrustState } from '@shared/rpc/TrustState'
import type { PhpBuild } from '../../src/main/config/php'
import { NO_BUILDS } from '../../src/main/builds'
import { Certificates } from '../../src/main/certs/certificates'
import { CompanionError } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { DataFolder } from '../../src/main/storage/data-folder'

/** Makes a certificate when the hostnames change, like the companion. */
class FakeCa {
  readonly issued: string[] = []
  readonly calls: [string, unknown][] = []
  readonly names = new Map<string, string>()
  error: ErrorCode | null = null
  root = '/d/ca/root.pem'
  bundle: string | null = '/d/ca/php-ca.pem'
  profiles: TrustState = 'not-trusted'
  /** Runs while a certificate is made. */
  during: () => Promise<unknown> = () => Promise.resolve()

  on = () => this

  async call<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push([method, params])
    await this.during()
    if (this.error) throw new CompanionError({ code: -32000, message: 'no', data: { code: this.error } })
    return this.answer(method, params) as T
  }

  private answer(method: string, params: unknown): unknown {
    if (method === 'ca.ensure') return { cert_path: this.root }
    if (method === 'ca.bundle') return { path: this.bundle }
    if (method === 'trust.status') return { ca: null, stores: [{ store: 'firefox-profiles', state: this.profiles }] }
    if (method !== 'cert.issue') return {}
    const { name, hostnames, force } = params as CertIssue
    const issued = force === true || this.names.get(name) !== hostnames.join()
    this.names.set(name, hostnames.join())
    if (issued) this.issued.push(`${name}: ${hostnames.join()}`)
    return { not_after: '2028-01-22T00:00:00Z', issued }
  }
}

describe('Certificates', () => {
  let dir: string
  let core: Core
  let companion: FakeCa
  let certs: Certificates
  const sync = vi.fn(() => Promise.resolve())
  const installTool = vi.fn(() => Promise.resolve())
  const add = async (name: string, https: 'off' | 'redirect' = 'redirect') => {
    await mkdir(join(dir, name))
    return core.projects.create({ name, root: join(dir, name), mode: 'static', https })
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-cert-')))
    core = await openCore(new DataFolder(join(dir, 'data')))
    companion = new FakeCa()
    sync.mockClear()
    installTool.mockClear()
    certs = new Certificates({ ...core, companion, builds: NO_BUILDS, routes: { sync }, installTool })
  })
  afterEach(async () => {
    await certs.check()
    await rm(dir, { recursive: true, force: true })
  })

  it('installs certutil only for a store that needs it', async () => {
    await certs.install('keychain')
    await certs.install('firefox-profiles')
    expect(installTool).not.toHaveBeenCalled()
    companion.profiles = 'needs-certutil'
    companion.calls.length = 0
    await certs.install('firefox-profiles')
    expect(installTool).toHaveBeenCalledExactlyOnceWith('certutil')
    expect(companion.calls.map(([m]) => m)).toEqual(['ca.ensure', 'trust.status', 'trust.install'])
    installTool.mockRejectedValueOnce(new Error('offline'))
    await expect(certs.install('firefox-profiles')).rejects.toThrow('offline')
    expect(companion.calls.at(-1)?.[0]).toBe('trust.status')
  })

  it('follows the projects (TLS-10 to TLS-12)', async () => {
    const seen = vi.fn()
    certs.on('issued', seen)
    await add('shop')
    await add('plain', 'off')
    await certs.check()
    expect(companion.issued).toEqual(['shop: shop.test'])
    expect(certs.statuses()).toEqual([{ id: 'shop', not_after: '2028-01-22T00:00:00Z', problem: null }])
    expect(sync).toHaveBeenCalledExactlyOnceWith(true)
    expect(seen).toHaveBeenCalledExactlyOnceWith('shop')

    await certs.check()
    expect(sync).toHaveBeenCalledTimes(1)
    await core.projects.update('shop', { hostnames: ['shop.test', 'www.shop.test'] })
    await core.projects.update('plain', { https: 'both' })
    await certs.check()
    expect(companion.issued.slice(1).sort()).toEqual(['plain: plain.test', 'shop: shop.test,www.shop.test'])

    await core.projects.update('shop', { https: 'off' })
    await core.projects.remove('plain')
    await certs.check()
    expect(certs.statuses()).toEqual([])
  })

  it('keeps the message of a problem, and tries again', async () => {
    const seen = vi.fn()
    certs.on('status', seen)
    companion.error = 'INTERNAL'
    await add('shop')
    await certs.check()
    expect(certs.statuses()).toEqual([{ id: 'shop', not_after: null, problem: 'No.' }])
    expect(seen).toHaveBeenCalledTimes(1)
    expect(sync).not.toHaveBeenCalled()
    companion.error = null
    await certs.check()
    expect(certs.statuses()[0]).toMatchObject({ problem: null })
    expect(seen).toHaveBeenCalledTimes(2)
  })

  it('makes a new certificate when the user asks', async () => {
    await add('shop')
    await add('plain', 'off')
    await certs.check()
    await expect(certs.reissue('shop')).resolves.toMatchObject({ id: 'shop', problem: null })
    expect(companion.issued).toHaveLength(2)
    expect(sync).toHaveBeenCalledTimes(2)
    await expect(certs.reissue('plain')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(certs.reissue('x')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('leaves nothing of a project that goes away at the same time', async () => {
    await add('shop')
    await certs.check()
    companion.during = async () => {
      companion.during = () => Promise.resolve()
      await core.projects.remove('shop')
      await mkdir(core.data.projectCerts('shop'), { recursive: true })
    }
    await certs.check()
    await certs.check()
    expect(certs.statuses()).toEqual([])
    expect(await readdir(join(core.data.path, 'certs'))).toEqual([])
  })

  it('gives PHP and Node the local CA (TLS-20, TLS-21)', async () => {
    const env = { NODE_EXTRA_CA_CERTS: '/d/ca/root.pem' }
    const php = { cafile: '/b/php/cacert.pem' } as PhpBuild
    expect(await certs.trust(php)).toEqual({ cafile: '/d/ca/php-ca.pem', env })
    expect(companion.calls.at(-1)).toEqual(['ca.bundle', { base: '/b/php/cacert.pem' }])
    companion.bundle = null
    expect(await certs.trust(null)).toEqual({ cafile: null, env })
    // A project starts also when the CA does not work.
    companion.error = 'INTERNAL'
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
    expect(await certs.trust(php)).toEqual({ cafile: '/b/php/cacert.pem', env: {} })
  })

  it('gives Node also the certificates of the system', async () => {
    const [own, system] = [join(dir, 'root.pem'), join(dir, 'system.pem')]
    await writeFile(own, 'OWN\n')
    await writeFile(system, 'COMPANY')
    companion.root = own
    const make = (nodeCa: string): Certificates => new Certificates({ ...core, companion, builds: NO_BUILDS, routes: { sync }, installTool, nodeCa })
    const joined = join(dir, 'node-ca.pem')
    expect((await make(system).trust(null)).env).toEqual({ NODE_EXTRA_CA_CERTS: joined })
    expect(await readFile(joined, 'utf8')).toBe('COMPANY\nOWN\n')
    // The file has the local CA already, for example because Webstack made it.
    expect((await make(joined).trust(null)).env).toEqual({ NODE_EXTRA_CA_CERTS: joined })
    expect(await readFile(joined, 'utf8')).toBe('COMPANY\nOWN\n')
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
    expect((await make(join(dir, 'none.pem')).trust(null)).env).toEqual({ NODE_EXTRA_CA_CERTS: own })
  })

  it('says when the user cancels a dialog', async () => {
    companion.error = 'CANCELLED'
    await expect(certs.install('keychain')).rejects.toMatchObject({ code: 'CANCELLED' })
    companion.error = 'TOOL_FAILED'
    await expect(certs.remove('keychain')).rejects.toMatchObject({ code: 'COMPANION' })
  })
})
