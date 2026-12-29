import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { get, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import { caddyfile, type RouterSite } from '../../src/main/config/caddy'
import type { StartTarget } from '../../src/main/config/types'
import { openCore, type Core } from '../../src/main/core'
import { anyPort, load, Router } from '../../src/main/runtime/router'
import { DataFolder } from '../../src/main/storage/data-folder'
import { FakeCompanion } from '../helpers/companion'
import { CADDY } from '../helpers/programs'

const site = (more: Partial<RouterSite> = {}): RouterSite => ({
  id: 'shop', name: 'Shop', hostnames: ['shop.test', 'www.shop.test'], https: 'redirect', cert: { cert: '/c/cert.pem', key: '/c/key.pem' }, starting: false, server: { name: 'nginx', port: 20_000, tls: null }, processes: [], ...more,
})
const file = (sites: RouterSite[], listen = { http: 80, https: 443, ipv6: true }, start: StartTarget | null = null) =>
  caddyfile({ platform: 'linux', admin: { socket: '/d/run/admin.sock' }, storage: '/d/s', listen, start, sites })

describe('caddyfile', () => {
  it('has the HTTP modes of WEB-6', () => {
    const blocks = (s: RouterSite) => file([s]).match(/^https?:\/\/\S+, .*$|reverse_proxy|redir .*/gm)
    const http = 'http://shop.test, http://www.shop.test {'
    const https = 'https://shop.test, https://www.shop.test {'
    expect(blocks(site())).toEqual([http, 'redir https://{host}{uri} 307', https, 'reverse_proxy'])
    expect(blocks(site({ https: 'both' }))).toEqual([http, 'reverse_proxy', https, 'reverse_proxy'])
    expect(blocks(site({ https: 'off' }))).toEqual([http, 'reverse_proxy'])
    expect(blocks(site({ cert: null }))).toEqual([http, 'reverse_proxy'])
    expect(file([site()], { http: 8080, https: 8443, ipv6: true })).toContain('redir https://{host}:8443{uri} 307')
  })

  it('sends HTTPS requests to the HTTPS port of the server', () => {
    const servers = (s: RouterSite) => file([s]).match(/(?<=reverse_proxy )\S+/g)
    const server = { name: 'Apache', port: 20_000, tls: 20_009 }
    expect(servers(site({ https: 'both', server }))).toEqual(['127.0.0.1:20000', 'https://127.0.0.1:20009'])
    expect(servers(site({ server }))).toEqual(['https://127.0.0.1:20009'])
  })

  it('sends the hostname of a process to its port', () => {
    const processes = [{ name: 'Vite', hostname: 'vite.shop.test', address: '[::1]:20001' }]
    const text = file([site({ processes })])
    expect(text.match(/^https?:\/\/[^ ].*|reverse_proxy .*|redir .*/gm)).toEqual([
      'http://shop.test, http://www.shop.test {', 'redir https://{host}{uri} 307', 'https://shop.test, https://www.shop.test {', 'reverse_proxy 127.0.0.1:20000 {',
      'http://vite.shop.test {', 'redir https://{host}{uri} 307', 'https://vite.shop.test {', 'reverse_proxy [::1]:20001 {',
    ])
    expect(file([site({ processes, server: null })])).not.toContain('20001')
  })

  it('has a start button only for a stopped project (WEB-7)', () => {
    const start = { port: 5000, key: 'k' }
    const text = (s: RouterSite, target: StartTarget | null) => file([s], undefined, target)
    const stopped = site({ server: null, https: 'both' })
    expect(text(stopped, start).match(/reverse_proxy .*/g)).toEqual(['reverse_proxy 127.0.0.1:5000 {', 'reverse_proxy 127.0.0.1:5000 {'])
    expect(text(stopped, start)).toContain('<button>')
    expect(text(stopped, null)).not.toMatch(/<button>|reverse_proxy/)
    expect(text(site(), start)).not.toMatch(/<button>|5000/)
  })

  it('shows that a project starts, and loads the page again without a script (WEB-7)', () => {
    const text = file([site({ server: null, starting: true })], undefined, { port: 5000, key: 'k' })
    expect(text).toContain('The project “Shop” starts.')
    expect(text).toContain('<meta http-equiv="refresh" content="1">')
    expect(text).not.toMatch(/<button>|is stopped/)
    // A button on the old page still works.
    expect(text).toContain('reverse_proxy 127.0.0.1:5000')
  })

  it('uses the sockets of the helper for each port', () => {
    const text = caddyfile({
      platform: 'linux', admin: { socket: '/a' }, storage: '/s', start: null, sites: [site()],
      listen: { http: 80, https: 443, ipv6: true, sockets: [{ fd: 3, port: 443 }, { fd: 4, port: 443 }, { fd: 5, port: 80 }, { fd: 6, port: 80 }] },
    })
    expect(text).not.toContain('default_bind')
    expect(text.match(/bind .*/g)).toEqual(['bind fd/5 fd/6', 'bind fd/3 fd/4', 'bind fd/5 fd/6'])
  })

  it('writes Windows paths', () => {
    const text = caddyfile({ platform: 'win32', admin: { port: 2100, secret: 'abc' }, storage: 'C:\\W\\s', listen: { http: 80, https: 443, ipv6: false }, start: null, sites: [] })
    expect(text).toContain('default_bind 127.0.0.1\n')
    expect(text).toContain('\tadmin 127.0.0.1:2100 {\n\t\torigins abc\n\t}\n')
    expect(text).toContain('storage file_system `C:/W/s`')
  })
})

describe('Router', () => {
  const builds: Builds = { ...NO_BUILDS, caddy: () => ({ path: '/b', version: '2', exe: '/b/caddy' }) }
  let dir: string
  let core: Core
  let companion: FakeCompanion
  const router = (b = builds) => new Router({ ...core, companion, builds: b, platform: 'linux', env: {} })
  const add = async (name: string) => {
    await mkdir(join(dir, name), { recursive: true })
    return core.projects.create({ name, root: join(dir, name), mode: 'static' })
  }
  const text = () => readFile(join(dir, 'data/config/caddy/Caddyfile'), 'utf8')

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-rt-')))
    core = await openCore(new DataFolder(join(dir, 'data')))
    companion = new FakeCompanion()
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('starts once, and reloads only for a change', async () => {
    const r = router()
    await r.start()
    await r.start()
    expect(r.status()).toEqual({ state: 'running', http: 80, https: 443, detail: null })
    expect(companion.take()).toEqual(['proc.stop router/caddy', 'proc.start router/caddy'])
    await r.sync()
    expect(companion.take()).toEqual([])

    await add('shop')
    await r.sync()
    expect(companion.take()).toEqual(['proc.run caddy'])
    expect(await text()).toContain('is stopped')
    await r.addProject('shop', null, new Set())
    expect(await text()).toContain('reverse_proxy 127.0.0.1:20000')
    await core.projects.update('shop', { hostnames: ['new.test'] })
    await r.sync()
    expect(await text()).toContain('http://new.test')
    await r.removeProject('shop')
    await r.sync(true)
    expect(companion.take()).toEqual(['proc.run caddy', 'proc.run caddy', 'proc.run caddy', 'proc.run caddy'])
  })

  it('has a page for a project from the start until it is ready (WEB-7)', async () => {
    const r = router()
    await add('shop')
    await r.start()
    await r.startProject('shop')
    expect(await text()).toContain('“shop” starts.')
    await r.addProject('shop', null, new Set())
    expect(await text()).not.toMatch(/starts\.|is stopped/)
    await r.removeProject('shop')
    // The start fails.
    await r.startProject('shop')
    await r.removeProject('shop')
    expect(await text()).toContain('“shop” is stopped.')
  })

  it('reports a stop of Caddy as a failure, but not when the app quits', async () => {
    const r = router()
    const seen: string[] = []
    r.on('status', (s) => seen.push(s.state))
    await r.start()
    companion.state('router/caddy', 'exited', { exit_code: 1 })
    expect(r.status()).toMatchObject({ state: 'failed', detail: 'Caddy stopped.' })
    companion.state('router/caddy', 'ready')
    await r.sync()
    seen.length = 0
    r.close()
    companion.state('router/caddy', 'stopping')
    companion.state('router/caddy', 'exited', { exit_code: 0 })
    companion.emit('exit')
    expect(seen).not.toContain('failed')
  })

  it('uses one reload for calls at the same time', async () => {
    const r = router()
    await r.start()
    companion.take()
    await Promise.all([r.sync(true), r.sync(), r.sync()])
    expect(companion.take()).toEqual(['proc.run caddy'])
  })

  it('uses high ports when the user may not open the ports (SYS-5)', async () => {
    companion.deniedPorts.add(80).add(443)
    companion.busyPorts.add(8080)
    const r = router()
    await r.start()
    expect(r.status()).toEqual({ state: 'running', http: 8081, https: 8443, detail: null })
    expect(r.ports()).toMatchObject({ http: 8081, https: 8443 })
  })

  it('takes the sockets of the helper when the helper is there', async () => {
    companion.deniedPorts.add(80).add(443)
    const r = router()
    await r.start()
    expect(r.ports()).toMatchObject({ http: 8080, https: 8443 })
    companion.helper = true
    expect(await r.retryPorts()).toBe(true)
    expect(r.status()).toEqual({ state: 'running', http: 80, https: 443, detail: null })
    expect(companion.running.get('router/caddy')).toMatchObject({ sockets: true, ready: { unix: join(dir, 'data/run/caddy-admin.sock') } })
    expect(await text()).toContain('bind fd/5')
    companion.take()
    expect(await r.retryPorts()).toBe(false)
    expect(companion.take()).toEqual([])

    companion.busyPorts.add(80)
    await r.restart()
    expect(r.status()).toMatchObject({ state: 'failed', detail: 'Port 80 is in use by "httpd" (process 7). The router starts when the port is free.' })
  })

  it('leaves the ports of the helper when the helper goes', async () => {
    companion.deniedPorts.add(80).add(443)
    companion.helper = true
    const r = router()
    await r.start()
    expect(r.ports()).toMatchObject({ http: 80, https: 443 })
    companion.helper = false
    expect(await r.leaveHelper()).toBe(true)
    expect(r.status()).toEqual({ state: 'running', http: 8080, https: 8443, detail: null })
    companion.take()
    // It does not use the helper now.
    expect(await r.leaveHelper()).toBe(false)
    expect(companion.take()).toEqual([])
  })

  it('says why it does not run', async () => {
    const none = router(NO_BUILDS)
    await none.start()
    expect(none.status()).toMatchObject({ state: 'stopped', detail: 'Caddy is not installed.' })
    companion.busyPorts.add(443)
    const r = router()
    await r.start()
    expect(r.status()).toMatchObject({ state: 'failed', detail: 'Port 443 is in use by "httpd" (process 7). The router starts when the port is free.' })
    companion.busyPorts.clear()
    await r.start()
    expect(r.status().state).toBe('running')
  })

  it('starts when its ports are free again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      companion.busyPorts.add(80)
      const r = router()
      const states: string[] = []
      r.on('status', (s) => states.push(s.state))
      await r.start()
      await vi.advanceTimersByTimeAsync(12_000)
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(r.status().state).toBe('running'))
      expect(states).toEqual(['failed', 'starting', 'running'])

      companion.busyPorts.add(80)
      const other = router()
      await other.start()
      other.close()
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(12_000)
      expect(other.status().state).toBe('failed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the program that takes a port while Caddy starts again, and waits for the port', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const r = router()
      await r.start()
      const log = join(dir, 'data/logs/router/caddy.log')
      await mkdir(join(log, '..'), { recursive: true })
      await writeFile(log, '{"level":"error","ts":1,"msg":"loading initial config: listen tcp"}\n')
      companion.state('router/caddy', 'exited', { exit_code: 1 })
      expect(r.status().detail).toBe('Caddy stopped. loading initial config: listen tcp')
      await writeFile(log, '{"level":"info","ts":1,"msg":"stopped previous server"}\n')
      companion.state('router/caddy', 'exited', { exit_code: 1 })
      expect(r.status().detail).toBe('Caddy stopped.')
      await vi.advanceTimersByTimeAsync(0)
      expect(r.status().state).toBe('failed')
      companion.busyPorts.add(80)
      companion.running.clear()
      companion.state('router/caddy', 'failed', { exit_code: 1 })
      await vi.advanceTimersByTimeAsync(0)
      expect(r.status().detail).toBe('Port 80 is in use by "httpd" (process 7). The router starts when the port is free.')
      await vi.advanceTimersByTimeAsync(6000)
      expect(r.status().state).toBe('failed')
      companion.busyPorts.clear()
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(r.status()).toMatchObject({ state: 'running', detail: null }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers when Caddy is ready after the time limit', async () => {
    const r = router()
    await r.start()
    companion.state('router/caddy', 'running', { detail: 'not ready after 10000 ms' })
    expect(r.status()).toMatchObject({ state: 'failed', detail: 'not ready after 10000 ms' })
    companion.state('router/caddy', 'ready')
    expect(r.status()).toMatchObject({ state: 'running', detail: null })
  })

  it('keeps the last good config', async () => {
    const r = router()
    await r.start()
    const good = await text()
    companion.configError = 'line 1\nbad'
    await add('shop')
    await r.sync()
    expect(r.status()).toMatchObject({ state: 'running', detail: 'The router did not accept its new config. bad' })
    expect(await text()).toBe(good)
    companion.configError = null
    await r.sync()
    expect(r.status().detail).toBeNull()
  })

  it('uses a certificate as soon as it exists', async () => {
    const r = router()
    const p = await add('shop')
    await r.start()
    expect(await text()).not.toContain('https://shop.test')
    const certs = core.data.projectCerts(p.id)
    await mkdir(certs, { recursive: true })
    for (const f of ['cert.pem', 'key.pem']) await writeFile(join(certs, f), '')
    await r.sync()
    expect(await text()).toContain('https://shop.test')
  })
})

describe.skipIf(!CADDY)('the CA of a real Caddy', () => {
  it('is not used, also for names that only this computer has', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ws-caddy-'))
    try {
      const path = join(folder, 'Caddyfile')
      await writeFile(path, file([site({ hostnames: ['shop.test', 'shop.localhost', 'shop.internal', 'shop.local'] })]))
      // `adapt` starts nothing, so an error here cannot change this computer.
      const { stdout } = await promisify(execFile)(CADDY!, ['adapt', '--config', path, '--adapter', 'caddyfile'])
      expect(stdout).toContain('shop.localhost')
      expect(stdout).not.toMatch(/"internal"|"pki"/)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!CADDY)('the admin port of a real Caddy', () => {
  it('takes each config, but only with the secret', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ws-caddy-'))
    const [http, https, port] = [await anyPort(), await anyPort(), await anyPort()]
    const config = (name: string) =>
      caddyfile({
        platform: process.platform, admin: { port, secret: 'abc' }, storage: join(folder, 's'), listen: { http, https, ipv6: false }, start: null,
        sites: [{ id: 'a', name, hostnames: ['a.test'], https: 'off', cert: null, starting: false, server: null, processes: [] }],
      })
    const file = join(folder, 'Caddyfile')
    await writeFile(file, config('first'))
    const caddy = spawn(CADDY!, ['run', '--config', file, '--adapter', 'caddyfile'], { stdio: 'ignore' })
    const page = () =>
      new Promise<string>((resolve, reject) => {
        const read = (res: IncomingMessage) => res.setEncoding('utf8').on('data', resolve)
        get({ host: '127.0.0.1', port: http, headers: { Host: 'a.test' }, agent: false }, read).on('error', reject)
      })
    try {
      await vi.waitFor(async () => expect(await page()).toContain('first'), 10_000)
      for (let n = 1; n <= 6; n++) {
        expect(await load(port, 'abc', config(`change ${n}`))).toBeNull()
        // Caddy can close a new connection when it changes the listener.
        await vi.waitFor(async () => expect(await page()).toContain(`change ${n}`))
      }
      expect(await load(port, 'wrong', config('bad'))).toContain('host not allowed')
      expect(await load(port, `127.0.0.1:${port}`, config('bad'))).toContain('host not allowed')
      expect(await load(port, 'abc', 'bad {')).toContain('error')
      expect(await page()).toContain('change 6')
    } finally {
      const ended = once(caddy, 'exit')
      caddy.kill()
      await ended
      await rm(folder, { recursive: true, force: true, maxRetries: 10 })
    }
  })
})
