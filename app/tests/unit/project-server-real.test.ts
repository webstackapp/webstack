// Runs the generated configs with real servers and PHP. Skipped when they are
// not installed. The folder names have characters that need quoting. Both
// servers must behave the same (WEB-40).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, openSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type RequestOptions, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectSchema, type Project } from '@shared/project'
import { apacheConfig } from '../../src/main/config/apache'
import { nginxConfig } from '../../src/main/config/nginx'
import { fpmConfig, phpIni, type PhpBuild } from '../../src/main/config/php'
import type { PhpAddress, ServerInput } from '../../src/main/config/types'
import { NEW_FILES } from '../../src/main/config/user-files'
import { APACHE, APACHE_MODULES, CGI, FPM, NGINX, freePort } from '../helpers/programs'

const root = process.getuid?.() === 0
const SERVERS = [
  {
    name: 'nginx',
    exe: NGINX,
    config: nginxConfig,
    // As root, the workers change to a user that cannot read the test folder.
    args: (conf: string, run: string) => ['-e', 'stderr', '-p', run, '-c', join(conf, 'nginx.conf'), ...(root ? ['-g', 'user root;'] : [])],
  },
  {
    name: 'Apache',
    // Apache does not run its workers as root.
    exe: root ? null : APACHE,
    config: (input: ServerInput) => apacheConfig(input, APACHE_MODULES),
    args: (conf: string) => ['-X', '-f', join(conf, 'httpd.conf')],
  },
]
const FPM_CASES = SERVERS.map((s) => ({ ...s, php: 'PHP-FPM' as const, phpExe: FPM, tls: false }))
const CASES = [
  ...FPM_CASES,
  ...SERVERS.map((s) => ({ ...s, php: 'php-cgi' as const, phpExe: CGI, tls: false })),
  // The front router sends HTTPS requests to a TLS port of Apache.
  { ...FPM_CASES[1]!, tls: true },
]

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }

async function until(what: string, ok: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`timeout: ${what}`)
}

const accepts = (port: number) =>
  new Promise<boolean>((r) => {
    const s = connect(port, '127.0.0.1', () => { s.destroy(); r(true) })
    s.once('error', () => r(false))
  })

for (const { name, exe, config, args, php: kind, phpExe, tls } of CASES) describe.skipIf(!exe || !phpExe)(`${name} and ${kind}${tls ? ' over TLS' : ''}`, () => {
  let dir: string
  let site: string
  let port: number
  let tlsPort: number
  let backend: Server
  let base: Project
  let address: PhpAddress
  let php: ChildProcess[] = []
  let web: ChildProcess | null = null
  const at = (...p: string[]) => join(dir, ...p)
  const origin = `${tls ? 'https' : 'http'}://shop.test`
  /** nginx sends a path, Apache a full URL. */
  const target = (a: Answer) => new URL(a.headers.location!, origin).href
  // Files, because Linux cannot open /dev/stdout when it is a socket, and the
  // pipes of Node.js are sockets.
  const log = (name: string) => openSync(at(name), 'a')

  const get = (path: string, options: RequestOptions = {}, body?: string) =>
    new Promise<Answer>((resolve, reject) => {
      const headers = { host: 'shop.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.9', ...(options.headers as object) }
      const to = { port: tls ? tlsPort : port, host: '127.0.0.1', path, agent: false as const, rejectUnauthorized: false, ...options, headers }
      const r = (tls ? httpsRequest : request)(to, (res) => {
        let text = ''
        res.setEncoding('utf8').on('data', (d: string) => (text += d)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
      })
      r.once('error', reject).end(body)
    })

  async function serve(change: object = {}, snippets: Record<string, string> = {}, ipv6 = new Set<string>()): Promise<void> {
    if (web) {
      const old = web
      const gone = new Promise((r) => old.once('exit', r))
      old.kill('SIGTERM')
      await gone
    }
    const project = projectSchema.parse({ ...base, ...change })
    const files = config({
      project, platform: process.platform, configDir: at('conf'), userDir: at('user'), runDir: at('run'), logDir: at('logs'),
      php: project.mode === 'php' ? address : null, ipv6, router: { http: 80, https: 443 },
      tls: tls ? { port: tlsPort, cert: at('cert.pem'), key: at('key.pem'), fingerprint: '1' } : null,
    })
    for (const [name, text] of Object.entries(files)) await writeFile(at('conf', name), text)
    const type = name === 'nginx' ? 'nginx' : 'apache'
    for (const [f, text] of Object.entries({ ...NEW_FILES[type], ...snippets })) await writeFile(at('user', type, f), text)
    const argv = args(at('conf'), at('run'))
    execFileSync(exe!, ['-t', ...argv], { stdio: ['ignore', log('test.out'), log('test.err')] })
    web = spawn(exe!, argv, { stdio: ['ignore', log('server.out'), log('server.err')] })
    const { pid } = web
    await until(`the server (process ${pid})`, () => accepts(port))
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), `ws it's $HOME "x" `))
    site = at('site $1 [a]')
    for (const d of ['conf', 'user/nginx', 'user/apache', 'files', 'run/tmp', 'run/sessions', 'logs', 'site $1 [a]/public/sub', 'site $1 [a]/public/files', 'site $1 [a]/public/app']) await mkdir(at(d), { recursive: true })
    const file = (name: string, text: string) => writeFile(join(site, 'public', name), text)
    await file('index.php', `<?php header('Content-Type: application/json'); echo json_encode(['server' => $_SERVER, 'get' => $_GET,
      'ini' => ini_get_all(null, false), 'env' => getenv('APP_ENV'), 'all' => (string) E_ALL, 'post' => strlen(file_get_contents('php://input'))]);`)
    await file('plain.php', '<?php echo "plain"; error_log("a php message"); echo $missing;')
    await file('style.css', 'a{}'.repeat(2000))
    await file('sub/index.html', 'sub')
    await file('files/a.txt', 'a')
    await file('app/index.php', '<?php echo "app";')
    await file('.env', 'SECRET')
    port = await freePort()
    tlsPort = await freePort()
    if (tls) {
      const files = ['-keyout', at('key.pem'), '-out', at('cert.pem')]
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=shop.test', ...files], { stdio: 'ignore' })
    }
    backend = createServer((req, res) => res.end(JSON.stringify({ url: req.url, headers: req.headers }))).listen(0, '127.0.0.1')
    await new Promise((r) => backend.once('listening', r))
    base = projectSchema.parse({
      schema: 1, id: 'shop', name: 'Shop', root: site, mode: 'php', php: { line: '8.3', workers: 2, settings: { memory_limit: '99M', 'date.timezone': 'Europe/Rome' } },
      server: { type: 'nginx', port }, web: { document_root: 'public', url_handling: 'front-controller' },
      hostnames: ['shop.test'], https: 'redirect', hosts_mode: 'keep',
    })
    const build: PhpBuild = { path: '/usr', version: '8.3.0', php: '/usr/bin/php', fpm: FPM, cgi: CGI, extDir: '/usr/lib/php', extensions: [] }
    const input = { project: base, build, platform: process.platform, customDir: at('conf'), runDir: at('run'), logDir: at('logs'), cafile: null, mail: { exe: at('webstack'), mark: at('mark') }, timezone: 'UTC' }
    await writeFile(at('conf/php.ini'), phpIni(input, 'web'))
    const env = { APP_ENV: 'it works', PHP_INI_SCAN_DIR: '' }
    const start = (argv: string[]) => php.push(spawn(phpExe!, [...argv, '-c', at('conf/php.ini')], { env, stdio: ['ignore', 'ignore', log('php.err')] }))
    if (kind === 'PHP-FPM') {
      const socket = at('run/fpm.sock')
      address = { socket }
      await writeFile(at('conf/fpm.conf'), fpmConfig(input, socket))
      start(['-F', '-y', at('conf/fpm.conf'), ...(root ? ['-R'] : [])])
      await until('FPM', () => existsSync(socket) || php[0]!.exitCode !== null)
    } else {
      address = { ports: [await freePort(), await freePort()] }
      for (const p of address.ports) start(['-b', `127.0.0.1:${p}`])
      for (const p of address.ports) await until('php-cgi', () => accepts(p))
    }
    expect(php[0]!.exitCode, readFileSync(at('php.err'), 'utf8')).toBeNull()
  }, 20_000)

  afterAll(async () => {
    web?.kill('SIGTERM')
    for (const p of php) p.kill('SIGTERM')
    php = []
    backend?.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('sends unknown paths to the front controller with the original values (WEB-4)', async () => {
    await serve()
    const r = await get('/products/5?a=1&b=2')
    expect(r.status).toBe(200)
    const { server, get: query, ini, env, all } = JSON.parse(r.body) as { server: Record<string, string>; get: object; ini: Record<string, string>; env: string; all: string }
    expect(server).toMatchObject({
      HTTPS: 'on', HTTP_HOST: 'shop.test', SERVER_NAME: 'shop.test', SERVER_PORT: '443', REQUEST_SCHEME: 'https', REMOTE_ADDR: '127.0.0.9',
      REQUEST_URI: '/products/5?a=1&b=2', SCRIPT_NAME: '/index.php', DOCUMENT_ROOT: join(site, 'public'), SCRIPT_FILENAME: join(site, 'public/index.php'),
    })
    expect(query).toEqual({ a: '1', b: '2' })
    expect(env).toBe('it works')
    expect(ini).toMatchObject({
      memory_limit: '99M', 'date.timezone': 'Europe/Rome', max_execution_time: '60', upload_max_filesize: '64M', post_max_size: '72M',
      'session.save_path': at('run/sessions'), error_log: at('logs/php-error.log'), error_reporting: all, // Not the same number in each PHP version.
    })
    // A request over TLS always has the scheme HTTPS.
    if (tls) return
    const http = JSON.parse((await get('/', { headers: { 'x-forwarded-proto': 'http' } })).body) as { server: Record<string, string> }
    expect(http.server['HTTPS']).toBeUndefined()
    expect(http.server['SERVER_PORT']).toBe('80')
  })

  it('serves files, folders and other scripts', async () => {
    await serve()
    expect((await get('/sub/')).body).toBe('sub')
    expect((await get('/app/')).body).toBe('app')
    const redirect = await get('/sub')
    expect([redirect.status, target(redirect)]).toEqual([301, `${origin}/sub/`])
    expect((await get('/plain.php')).body).toMatch(/^plain/)
    await until('PHP error log', async () => (await readFile(at('logs/php-error.log'), 'utf8').catch(() => '')).includes('a php message'))
    const info = JSON.parse((await get('/index.php/a/b')).body) as { server: Record<string, string> }
    expect(info.server).toMatchObject({ PATH_INFO: '/a/b', SCRIPT_NAME: '/index.php' })
    const plain = JSON.parse((await get('/index.php')).body) as { server: Record<string, string> }
    expect(plain.server['PATH_INFO'] ?? '').toBe('')
    expect((await get('/none.php')).status).toBe(404)
    expect((await get('/files/')).status).toBe(403)
    for (const p of ['/.env', '/.git/config']) expect((await get(p)).status, p).toBe(404)
    const css = await get('/style.css', { headers: { 'accept-encoding': 'gzip' } })
    expect(css.headers).toMatchObject({ 'content-type': 'text/css; charset=utf-8', 'content-encoding': 'gzip' })
    await until('access log', () => readFileSync(at('server.out'), 'utf8').includes('"GET /style.css HTTP/1.1" 200'))
    expect(readFileSync(at('server.out'), 'utf8')).toContain('127.0.0.9 - [')
  })

  it('runs PHP in a folder with a question mark in its name', async () => {
    const root = at('what? [b]')
    await mkdir(join(root, 'public'), { recursive: true })
    await writeFile(join(root, 'public/index.php'), '<?php echo $_SERVER["SCRIPT_FILENAME"], "|", $_SERVER["SCRIPT_NAME"], "|", $_SERVER["QUERY_STRING"];')
    await serve({ root })
    const answer = (query: string) => ({ status: 200, body: [join(root, 'public/index.php'), '/index.php', query].join('|') })
    expect(await get('/')).toMatchObject(answer(''))
    expect(await get('/index.php?a=b.php?c')).toMatchObject(answer('a=b.php?c'))
    expect(await get('/products/5?a=1')).toMatchObject(answer('a=1'))
  })

  it('accepts a body up to the limit', async () => {
    await serve({ web: { ...base.web, max_upload_mb: 1 } })
    const post = (mb: number) => get('/', { method: 'POST' }, 'x'.repeat(mb * 1024 * 1024))
    expect((JSON.parse((await post(8)).body) as { post: number }).post).toBe(8 * 1024 * 1024)
    expect((await post(10)).status).toBe(413)
  })

  it('applies headers, redirects, proxy routes and CORS (WEB-40)', async () => {
    const api = (backend.address() as AddressInfo).port
    await serve({
      web: {
        ...base.web, cors: true, directory_listing: true, compression: false,
        headers: [{ name: 'X-Test', value: 'a "b" $host \\ ;' }],
        redirects: [{ from: '/old%20page', to: 'https://example.com/$x?y=1', status: 301 }, { from: '/a', to: '/b', status: 307 }],
        proxy_routes: [{ path: '/api', port: api }],
      },
    })
    const r = await get('/plain.php')
    expect(r.headers).toMatchObject({ 'x-test': 'a "b" $host \\ ;', 'access-control-allow-origin': '*' })
    const old = await get('/old%20page')
    expect([old.status, old.headers.location]).toEqual([301, 'https://example.com/$x?y=1'])
    expect(target(await get('/a'))).toBe(`${origin}/b`)
    expect((await get('/files/')).body).toContain('a.txt')

    for (const p of ['/api', '/api/x?q=1']) {
      const seen = JSON.parse((await get(p)).body) as { url: string; headers: Record<string, string> }
      expect(seen.url).toBe(p)
      expect(seen.headers).toMatchObject({ host: 'shop.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.9' })
    }
    expect((JSON.parse((await get('/apis')).body) as { server: Record<string, string> }).server['SCRIPT_NAME']).toBe('/index.php')

    const pre = await get('/x', { method: 'OPTIONS', headers: { origin: 'https://o.test', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-a' } })
    expect(pre.status).toBe(204)
    expect(pre.headers).toMatchObject({ 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-a' })
    expect(pre.headers['access-control-allow-methods']).toContain('PUT')
  })

  it.runIf(name === 'Apache')('reads .htaccess files (WEB-23)', async () => {
    await serve({ web: { ...base.web, url_handling: 'none' } })
    const file = at('site $1 [a]/public/.htaccess')
    await writeFile(file, `
      Options -Indexes
      DirectoryIndex plain.php
      <IfModule mod_rewrite.c>
        RewriteEngine On
        RewriteCond %{REQUEST_FILENAME} !-f
        RewriteRule ^old/(.*)$ index.php?old=$1 [L,QSA]
      </IfModule>
      <Files "style.css">
        Order allow,deny
        Deny from all
      </Files>
      Header set X-From htaccess`)
    try {
      const r = await get('/')
      expect(r.body).toMatch(/^plain/)
      expect(r.headers['x-from']).toBe('htaccess')
      const old = JSON.parse((await get('/old/a?b=1')).body) as { get: object; server: Record<string, string> }
      expect(old.get).toEqual({ old: 'a', b: '1' })
      expect(old.server).toMatchObject({ SCRIPT_NAME: '/index.php', REQUEST_URI: '/old/a?b=1' })
      expect((await get('/style.css')).status).toBe(403)
      expect((await get('/.htaccess')).status).toBe(404)
      expect((await get('/none')).status).toBe(404)
    } finally {
      await rm(file)
    }
  })

  it('gives the snippets priority over the settings form (WEB-31)', async () => {
    await writeFile(at('files/a b.php'), '<?php echo $_SERVER["SCRIPT_FILENAME"];')
    const snippets: Record<string, string> =
      name === 'nginx'
        ? {
            'top.conf': 'map $uri $kind { default page; ~\\.css$ style; }\n',
            'server.conf': `client_max_body_size 1m; autoindex on; add_header X-Kind $kind always;
              location / { try_files $uri $uri/ @lost; }
              location @lost { return 404 "lost"; }
              location ~ ^/alias/(.+\\.php)$ {
                fastcgi_pass webstack_php;
                fastcgi_param REDIRECT_STATUS 200; fastcgi_param REQUEST_METHOD $request_method;
                fastcgi_param SCRIPT_FILENAME "${at('files').replaceAll('"', '\\"').replaceAll('$', '${webstack_dollar}')}/$1";
              }`,
          }
        : {
            'top.conf': 'Define kind_page page\nLoadModule status_module ' + JSON.stringify(`${APACHE_MODULES}/mod_status.so`),
            'server.conf': `RewriteRule "^/post" - [R=413,L]
              Alias "/alias" ${JSON.stringify(at('files'))}
              <Directory ${JSON.stringify(at('files'))}>
                Require all granted
              </Directory>
              <Directory ${JSON.stringify(at('site $1 ?a?/public'))}>
                Options +Indexes
                RewriteEngine Off
              </Directory>
              ErrorDocument 404 "lost"
              Header always set X-Kind "\${kind_page}"
              <FilesMatch "\\.css$">
                Header always set X-Kind style
              </FilesMatch>`,
          }
    await serve({}, snippets)
    expect((await get('/alias/a%20b.php')).body).toBe(at('files/a b.php'))
    expect((await get('/files/')).body).toContain('a.txt')
    expect(await get('/none')).toMatchObject({ status: 404, body: 'lost' })
    expect((await get('/post', { method: 'POST' }, 'x'.repeat(2 * 1024 * 1024))).status).toBe(413)
    expect((await get('/style.css')).headers['x-kind']).toBe('style')
    expect((await get('/plain.php')).headers['x-kind']).toBe('page')
  })

  // The front router uses no TLS port in Proxy mode.
  it.skipIf(tls)('sends all requests to the process in Proxy mode (WEB-4, WEB-40)', async () => {
    const app = createServer((req, res) => {
      if (req.url !== '/stream') return void res.end(JSON.stringify({ app: req.url, headers: req.headers }))
      res.setHeader('content-type', 'text/html')
      res.write('first')
      next = () => res.end('second')
    })
    let next = (): void => undefined
    // An echo is enough: the server does not read the data of a WebSocket connection.
    app.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      socket.pipe(socket)
    })
    await new Promise<void>((r) => app.listen(0, 'localhost', r))
    const ports = { app: (app.address() as AddressInfo).port, api: (backend.address() as AddressInfo).port }
    // `localhost` is `::1` first on some systems.
    const ipv6 = new Set((app.address() as AddressInfo).family === 'IPv6' ? ['app'] : [])
    const command = (id: keyof typeof ports) => ({ id, name: `${id} "é"`, kind: 'process', cmd: 'x', serves_http: { port: ports[id] } })
    await serve({
      mode: 'proxy', php: null, proxy_command: 'app', commands: [command('app'), command('api')],
      web: { redirects: [{ from: '/old', to: '/new' }], headers: [{ name: 'X-Test', value: 'a' }], proxy_routes: [{ path: '/api', port: ports.app }, { path: '/api/v2', command: 'api' }] },
    }, {}, ipv6)
    for (const p of ['/', '/a?b=1', '/index.php', '/node_modules/.vite/deps/x.js', '/a%2Fb%20c', '/api/x']) {
      const r = await get(p)
      const seen = JSON.parse(r.body) as { app: string; headers: Record<string, string> }
      expect(seen.app).toBe(p)
      expect(seen.headers).toMatchObject({ host: 'shop.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.9' })
      expect(r.headers['x-test']).toBe('a')
    }
    expect(JSON.parse((await get('/api/v2/x')).body)).toMatchObject({ url: '/api/v2/x' })
    expect(target(await get('/old'))).toBe(`${origin}/new`)

    const headers = { host: 'shop.test', 'accept-encoding': 'gzip' }
    const to = { port, host: '127.0.0.1', agent: false as const }
    const parts = await new Promise<string[]>((resolve, reject) => {
      request({ ...to, path: '/stream', headers }, (res) => {
        const text: string[] = []
        const plain = res.pipe(createGunzip())
        // The second part comes only after the first one is here.
        plain.setEncoding('utf8').on('data', (d: string) => { text.push(d); next() }).on('end', () => resolve(text))
      }).once('error', reject).end()
    })
    expect(parts).toEqual(['first', 'second'])
    const echo = await new Promise<string>((resolve, reject) => {
      request({ ...to, path: '/ws', headers: { ...headers, upgrade: 'websocket', connection: 'Upgrade' } })
        .once('upgrade', (_, socket) => {
          socket.once('data', (d: Buffer) => { resolve(d.toString()); socket.destroy() })
          socket.write('ping')
        })
        .once('error', reject).end()
    })
    expect(echo).toBe('ping')

    app.closeAllConnections()
    await new Promise((r) => app.close(r))
    const down = await get('/')
    expect([502, 503]).toContain(down.status)
    expect(down.headers['content-type']).toMatch(/^text\/html/)
    expect(down.body).toContain('app &#34;&#233;&#34; does not answer.')
  })

  it('does not send PHP source in Static mode', async () => {
    await serve({ mode: 'static', php: null })
    expect((await get('/plain.php')).status).toBe(404)
    expect((await get('/sub/')).body).toBe('sub')
    expect((await get('/none')).status).toBe(404)
  })
})
