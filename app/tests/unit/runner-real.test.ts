// Runs a project with the real companion, nginx and PHP-FPM. Skipped when
// they are not installed.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Certificates } from '../../src/main/certs/certificates'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { Router } from '../../src/main/runtime/router'
import { ProjectRunner } from '../../src/main/runtime/runner'
import { StartButton } from '../../src/main/runtime/start-button'
import { DataFolder } from '../../src/main/storage/data-folder'
import { CADDY, COMPANION, FPM, NGINX, realBuilds, freePort } from '../helpers/programs'
import { NO_SERVICES, noMail } from '../helpers/companion'

// Apache does not run its workers as root.
const SERVERS = (['nginx', 'apache'] as const).filter((s) => s === 'nginx' || process.getuid?.() !== 0)

describe.skipIf(!COMPANION || !NGINX || !FPM || !CADDY)('a project with real programs', () => {
  let dir: string
  let core: Core
  let companion: CompanionClient
  let router: Router
  let certs: Certificates
  let runner: ProjectRunner
  let startButton: StartButton

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws real-')))
    const data = new DataFolder(join(dir, 'data'))
    core = await openCore(data)
    await core.settings.update({ network: { http_port: await freePort(), https_port: await freePort() } })
    companion = new CompanionClient(COMPANION!, ['supervise', '--data', data.path])
    companion.start()
    await companion.hello('0.0.0')
    const base = { ...core, companion, builds: await realBuilds(dir) }
    startButton = new StartButton((id) => runner.start(id))
    await startButton.listen()
    router = new Router({ ...base, startButton })
    certs = new Certificates({ ...base, routes: router, installTool: () => Promise.resolve() })
    // The test must not change the hosts file of this computer.
    const hosts = { addProject: () => Promise.resolve(), removeProject: () => Promise.resolve() }
    runner = new ProjectRunner({ ...base, services: NO_SERVICES, blockedMail: noMail(core, COMPANION!), routes: router, hosts, trust: (php) => certs.trust(php) })
  })

  afterEach(async () => {
    startButton.close()
    await companion.stop()
    // The runner can still write the config after the last change of a file.
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  /** One request to the router, with the hostname in SNI and in the Host header. */
  const get = (url: string, ca?: string, method = 'GET', headers: Record<string, string> = {}) =>
    new Promise<{ status: number; location?: string; body: string; type?: string; cors?: string }>((resolve, reject) => {
      const { protocol, hostname, host, pathname } = new URL(url)
      const secure = protocol === 'https:'
      const { http: h, https: s } = router.ports()
      const req = (secure ? https : http)(
        { host: '127.0.0.1', port: secure ? s : h, path: pathname, method, agent: false, servername: hostname, ca, headers: { host, ...headers } },
        (res) => {
          let body = ''
          res.setEncoding('utf8').on('data', (d: string) => (body += d)).on('end', () => resolve({ status: res.statusCode!, location: res.headers.location, body, type: res.headers['content-type'], cors: res.headers['access-control-allow-origin'] }))
        },
      )
      req.once('error', reject).end()
    })

  it.each(SERVERS)('sends requests to a process on %s, over HTTPS (PROC-10)', async (server) => {
    const root = join(dir, 'site')
    await mkdir(root)
    const app = (text: string) => writeFile(join(root, 'app.cjs'), `require('node:http').createServer((req, res) => res.end(${text})).listen(process.env.PORT, 'localhost')`)
    await app('req.headers.host + " " + req.headers["x-forwarded-proto"] + " " + req.url')
    const p = await core.projects.create({
      name: 'Shop', root, mode: 'proxy', server,
      commands: [{ id: 'web', name: 'Web', kind: 'process', cmd: `"${process.execPath}" app.cjs`, serves_http: {}, restart: { policy: 'never' } }],
    })
    await certs.check()
    const ca = await readFile((await certs.ca()).cert_path, 'utf8')
    await runner.start(p.id)
    expect(runner.status(p.id)).toMatchObject({ state: 'running', parts: [{ ok: true }, { name: 'Web', ok: true }] })
    const url = 'https://shop.test/.a/b.php'
    expect(await get(url, ca)).toMatchObject({ status: 200, body: 'shop.test https /.a/b.php' })

    await runner.commands.stop(p.id, 'web')
    const down = await get(url, ca)
    expect(down.status).toBeGreaterThanOrEqual(502)
    expect(down.body).toContain('Web does not answer.')
    await app('"new"')
    await runner.commands.start(p.id, 'web')
    await runner.commands.settled(p.id, 'web')
    expect((await get(url, ca)).body).toBe('new')
    await runner.stop(p.id)
  }, 30_000)

  it('sends the hostname of a process directly to it', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'app.cjs'), `require('node:http').createServer((req, res) => {
      res.setHeader('access-control-allow-origin', 'https://wrong.test')
      res.end(process.env.WEBSTACK_DEV_URL + ' ' + req.headers.host + ' ' + req.headers['x-forwarded-proto'])
    }).listen(process.env.PORT, 'localhost')`)
    const p = await core.projects.create({
      name: 'Shop', root, mode: 'static', https: 'both',
      commands: [{ id: 'vite', name: 'Vite', kind: 'process', cmd: `"${process.execPath}" app.cjs`, serves_http: { hostname: 'vite.shop.test' } }],
    })
    await certs.check()
    const ca = await readFile((await certs.ca()).cert_path, 'utf8')
    const vite = 'https://vite.shop.test/'
    await router.start()
    expect((await get(vite, ca)).body).toContain('is stopped')
    await runner.start(p.id)
    await runner.commands.settled(p.id, 'vite')
    const page = await get(vite, ca, 'GET', { origin: 'https://shop.test:8443' })
    expect(page).toMatchObject({ body: `https://vite.shop.test:${router.ports().https} vite.shop.test https`, cors: 'https://shop.test:8443' })
    expect((await get(vite, ca, 'GET', { origin: 'https://xshop.test' })).cors).toBe('https://wrong.test')
    await runner.commands.stop(p.id, 'vite')
    expect(await get(vite, ca)).toMatchObject({ status: 502, body: expect.stringContaining('Vite does not answer.') as string })
    await runner.stop(p.id)
  }, 30_000)

  it.each(SERVERS)('serves PHP on %s, applies settings, recovers and stops', async (server) => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.php'), '<?php error_log("hello log"); echo json_encode([ini_get("memory_limit"), ini_get("precision"), getmypid(), getenv("APP_ENV")]);')
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3', server })
    await core.projects.update(p.id, { env: [{ name: 'APP_ENV', value: 'local', secret: false }] })
    await mkdir(join(core.data.projectUserConfig(p.id), 'php'), { recursive: true })
    await writeFile(join(core.data.projectUserConfig(p.id), 'php/custom.ini'), 'precision = 9\n')
    await runner.start(p.id)
    expect(runner.status(p.id)).toMatchObject({ state: 'running', parts: [{ name: 'PHP', ok: true }, { name: server === 'nginx' ? 'nginx' : 'Apache', ok: true }] })

    const url = () => `http://127.0.0.1:${core.projects.get(p.id).server.port}/`
    // Apache closes idle connections when it reloads, so each request uses its own.
    const load = () => fetch(url(), { headers: { connection: 'close' } })
    const get = async () => (await (await load()).json()) as [string, string, number, string]
    expect((await get()).filter((_, i) => i !== 2)).toEqual(['256M', '9', 'local'])

    const logs = core.data.projectLogs(p.id)
    await expect.poll(() => readFile(join(logs, `${server}-access.log`), 'utf8')).toContain('"GET / HTTP/1.1" 200')
    expect(await readFile(join(logs, 'php-error.log'), 'utf8')).toContain('hello log')

    await core.projects.update(p.id, { php: { settings: { memory_limit: '99M' } }, web: { headers: [{ name: 'X-New', value: '1' }] } })
    await runner.apply(p.id)
    expect((await get())[0]).toBe('99M')
    // Apache looks for signals once each second.
    await expect.poll(async () => (await load()).headers.get('x-new'), { timeout: 5000 }).toBe('1')

    // The companion starts a process that crashed again.
    const { children } = await companion.call<{ children: { id: string; pid: number }[] }>('proc.list')
    process.kill(children.find((c) => c.id.endsWith(`/${server}`))!.pid, 'SIGKILL')
    await expect.poll(() => runner.status(p.id).state).toBe('degraded')
    await expect.poll(() => runner.status(p.id).state, { timeout: 5000 }).toBe('running')
    expect((await get())[0]).toBe('99M')

    await runner.stop(p.id)
    expect(runner.status(p.id).state).toBe('stopped')
    await expect(load()).rejects.toThrow()
    const left = await companion.call<{ children: { id: string }[] }>('proc.list')
    expect(left.children.map((c) => c.id)).toEqual(['router/caddy'])
  }, 30_000)

  it('starts a stopped project from its page, but not for a different website (WEB-7)', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.html'), 'it runs')
    const p = await core.projects.create({ name: 'Shop', root, mode: 'static' })
    await core.projects.update(p.id, { https: 'off' })
    await router.start()
    const { http: port } = router.ports()
    const site = `http://${p.hostnames[0]}:${port}`
    const press = (headers: Record<string, string>) => get(`${site}/.webstack/start`, undefined, 'POST', headers)
    expect(await get(`${site}/a`)).toMatchObject({ status: 503, body: expect.stringContaining('action="/.webstack/start"') as string })

    const key = { 'x-webstack-project': p.id, 'x-webstack-key': 'guess' }
    const refused: Record<string, string>[] = [{}, { origin: 'null' }, { origin: 'https://evil.example' }, { origin: `https://other.test:${port}`, ...key }]
    for (const headers of refused) expect((await press(headers)).status).toBe(403)
    expect((await get(`${site}/.webstack/start`)).status).toBe(503)
    // The port of the button without the router.
    const direct = `http://127.0.0.1:${startButton.target!.port}/.webstack/start`
    for (const headers of [{}, key]) {
      expect((await fetch(direct, { method: 'POST', headers: { origin: new URL(direct).origin, ...headers } })).status).toBe(404)
    }
    expect(runner.status(p.id).state).toBe('stopped')

    await router.startProject(p.id)
    expect(await get(`${site}/a`)).toMatchObject({ status: 503, body: expect.stringMatching(/http-equiv="refresh".*“Shop” starts\./) as string })
    expect(await press({ origin: site, referer: `${site}/index.html?a=1` })).toMatchObject({ status: 303, location: `${site}/index.html?a=1` })
    expect(runner.status(p.id).state).toBe('running')
    expect((await get(`${site}/index.html`)).body).toBe('it runs')

    await runner.stop(p.id)
    expect((await press({ origin: site, referer: 'https://evil.example/' })).location).toBe(`${site}/`)
    await runner.stop(p.id)
    runner.start = () => Promise.reject(new Error('no'))
    expect(await press({ origin: site })).toMatchObject({ status: 500, body: expect.stringContaining('did not start') as string })
  }, 30_000)

  it.each(SERVERS)('applies the files of the user on %s, and keeps the last valid config (WEB-31 to WEB-36)', async (server) => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.php'), '<?php echo ini_get("precision");')
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3', server })
    const user = (...path: string[]) => join(core.data.projectUserConfig(p.id), ...path)
    const header = (value: string) => (server === 'nginx' ? `add_header X-A ${value} always;\n` : `Header always set X-A ${value}\n`)
    const get = async (port: number) => {
      const r = await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } })
      return [r.headers.get('x-a'), await r.text()]
    }
    const answers = (...want: (string | null)[]) => expect.poll(() => get(core.projects.get(p.id).server.port), { timeout: 5000 }).toEqual(want)
    const error = () => runner.status(p.id).config_error
    await runner.start(p.id)
    await answers(null, '14')

    // An external editor saves a file (WEB-34).
    const snippet = user(server, 'server.conf')
    const comment = await readFile(snippet, 'utf8')
    expect(comment).toMatch(/^# Webstack creates this file/)
    await writeFile(snippet, comment + header('1'))
    await answers('1', '14')
    await writeFile(user('php/php.ini'), 'precision = 5\n')
    await answers('1', '5')

    await writeFile(snippet, header('2') + `nonsense${server === 'nginx' ? ';' : ''}\n`)
    await expect.poll(error, { timeout: 5000 }).toMatchObject({ file: snippet, line: 2, message: expect.stringContaining('nonsense') as string })
    expect(runner.status(p.id)).toMatchObject({ state: 'running', problem: expect.stringContaining('nonsense') as string })
    await answers('1', '5')
    await runner.restart(p.id)
    expect(runner.status(p.id)).toMatchObject({ state: 'degraded', config_error: { line: 2 }, parts: [{ ok: true }, { ok: false }] })
    await writeFile(snippet, header('2'))
    await expect.poll(() => runner.status(p.id), { timeout: 5000 }).toMatchObject({ state: 'running', config_error: null, problem: null })
    await answers('2', '5')

    // Manual mode (WEB-32, WEB-33).
    const manual = user(server, 'manual.conf')
    await runner.setManual(p.id, true)
    await answers('2', '5')
    const text = await readFile(manual, 'utf8')
    await writeFile(manual, text.replace(/^.*include .*server\.conf"?;?$/gim, (l) => (l.includes('managed') ? l : header('3'))))
    await answers('3', '5')
    await writeFile(manual, text.replace(/^.*include .*managed.*$/gim, ''))
    await expect.poll(error, { timeout: 5000 }).toMatchObject({ file: manual, message: expect.stringContaining('must include') as string })
    await answers('3', '5')
    // The app still controls the address.
    await writeFile(manual, text)
    await expect.poll(error, { timeout: 5000 }).toBeNull()
    await core.projects.update(p.id, { server: { port: await freePort() } })
    await runner.apply(p.id)
    await answers('2', '5')
    await runner.setManual(p.id, false)
    await answers('2', '5')
    expect(await readFile(manual, 'utf8')).toBe(text)
    await runner.setManual(p.id, true)
    expect((await readdir(user(server))).sort()).toEqual([expect.stringMatching(/^manual\.20.*\.conf$/), 'manual.conf', 'server.conf', 'top.conf'])
    expect(runner.status(p.id)).toMatchObject({ state: 'running', config_error: null, problem: null })
  }, 40_000)

  it.skipIf(!SERVERS.includes('apache'))('changes the server of a running project in the two directions (WEB-24)', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.php'), '<?php echo $_SERVER["SERVER_SOFTWARE"];')
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3', server: 'nginx' })
    await runner.start(p.id)
    for (const type of ['apache', 'nginx'] as const) {
      await core.projects.update(p.id, { server: { type } })
      await runner.apply(p.id)
      expect(runner.status(p.id)).toMatchObject({ state: 'running', problem: null })
      const r = await fetch(`http://127.0.0.1:${p.server.port}/`, { headers: { connection: 'close' } })
      expect((await r.text()).toLowerCase()).toMatch(new RegExp(`^${type}`))
    }
  }, 30_000)

  it('says why PHP does not start', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3' })
    // The socket path is a folder, so FPM cannot listen.
    await mkdir(join(core.data.run, 'fpm-shop.sock'), { recursive: true, mode: 0o700 })
    await runner.start(p.id)
    const s = runner.status(p.id)
    expect(s.state).toBe('degraded')
    expect(s.parts[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/exit code|not ready/) as string })
  }, 30_000)

  it('routes hostnames over HTTP and HTTPS (WEB-4 to WEB-9)', async () => {
    await router.start()
    expect(router.status()).toMatchObject({ state: 'running', detail: null })
    const unknown = await get('http://old.test/x')
    expect(unknown).toMatchObject({ status: 404, type: 'text/html; charset=utf-8' })
    expect(unknown.body).toContain('No project uses old.test.')
    expect(unknown.body).toContain('body{font:16px')

    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.php'), '<?php echo json_encode(array_intersect_key($_SERVER, array_flip(["HTTPS", "HTTP_HOST", "SERVER_PORT", "REMOTE_ADDR", "REQUEST_URI"])));')
    const p = await core.projects.create({ name: 'My `shop` {host}', root, mode: 'php', php_line: '8.3', hostnames: ['shop.test', 'www.shop.test'], https: 'both', web: { url_handling: 'front-controller' } })
    await certs.check()
    expect(certs.statuses()).toMatchObject([{ id: p.id, problem: null }])
    const ca = await readFile((await certs.ca()).cert_path, 'utf8')
    const stopped = await get('https://shop.test/', ca)
    expect(stopped.status).toBe(503)
    expect(stopped.body).toContain('The project “My `shop` &#123;host&#125;” is stopped.')

    await runner.start(p.id)
    expect(runner.status(p.id).state).toBe('running')
    const { http: h, https: s } = router.ports()
    expect(JSON.parse((await get('https://www.shop.test/a/b', ca)).body)).toEqual({
      HTTPS: 'on', HTTP_HOST: 'www.shop.test', SERVER_PORT: String(s), REMOTE_ADDR: '127.0.0.1', REQUEST_URI: '/a/b',
    })
    expect(JSON.parse((await get('http://shop.test/')).body)).toMatchObject({ SERVER_PORT: String(h) })

    await core.projects.update(p.id, { https: 'redirect' })
    await router.sync()
    expect(await get('http://shop.test/a')).toMatchObject({ status: 307, location: `https://shop.test:${s}/a` })

    await companion.call('proc.stop', { id: `project:${p.id}/nginx` })
    const down = await get('https://shop.test/', ca)
    expect(down).toMatchObject({ status: 502, type: 'text/html; charset=utf-8' })
    expect(down.body).toContain('nginx does not answer')

    await runner.stop(p.id)
    // A new hostname gets HTTPS with no restart (TLS-12).
    await core.projects.update(p.id, { hostnames: ['shop.test', 'new.shop.test'] })
    await certs.check()
    expect((await get('https://new.shop.test/', ca)).status).toBe(503)
  }, 30_000)

  it.skipIf(process.getuid?.() === 0)('gives rewrite rules of Apache the correct scheme (WEB-23)', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    await writeFile(join(root, 'index.php'), '<?php echo "ok ", $_SERVER["REQUEST_SCHEME"];')
    await writeFile(join(root, '.htaccess'), `RewriteEngine On
      RewriteCond %{HTTPS} off
      RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]
      RewriteCond %{REQUEST_SCHEME} !=https
      RewriteRule ^ - [R=500,L]`)
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3', hostnames: ['shop.test'], https: 'both', server: 'apache' })
    await router.start()
    await certs.check()
    await runner.start(p.id)
    expect(runner.status(p.id)).toMatchObject({ state: 'running', problem: null })
    expect(await get('http://shop.test/a')).toMatchObject({ status: 301, location: 'https://shop.test/a' })
    expect(await get('https://shop.test/', await readFile((await certs.ca()).cert_path, 'utf8'))).toMatchObject({ status: 200, body: 'ok https' })
    // Manual mode keeps the port in the managed file.
    await runner.setManual(p.id, true)
    expect(runner.status(p.id)).toMatchObject({ state: 'running', problem: null })
    expect(await get('http://shop.test/a')).toMatchObject({ status: 301 })
    expect(await get('https://shop.test/', await readFile((await certs.ca()).cert_path, 'utf8'))).toMatchObject({ status: 200 })
  }, 30_000)

  it('lets PHP call another project over HTTPS (TLS-21)', async () => {
    const root = join(dir, 'site')
    await mkdir(root)
    // The system does not know the hostname, so PHP connects to the address and checks the name.
    await writeFile(join(root, 'index.php'), `<?php
      if (isset($_GET['hello'])) exit('hello from PHP');
      $context = stream_context_create(['ssl' => ['peer_name' => 'shop.test'], 'http' => ['header' => 'Host: shop.test']]);
      echo file_get_contents("https://127.0.0.1:{$_GET['port']}/?hello", false, $context);`)
    const p = await core.projects.create({ name: 'Shop', root, mode: 'php', php_line: '8.3', hostnames: ['shop.test'], https: 'both' })
    await router.start()
    await certs.check()
    await runner.start(p.id)
    const r = await fetch(`http://127.0.0.1:${p.server.port}/?port=${router.ports().https}`)
    expect(await r.text()).toBe('hello from PHP')
  }, 30_000)
})
