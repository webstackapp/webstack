import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectSchema, type Project } from '@shared/project'
import { apacheConfig } from '../../src/main/config/apache'
import { nginxConfig } from '../../src/main/config/nginx'
import { activeExtensions, fpmConfig, phpIni, type PhpBuild } from '../../src/main/config/php'
import { apache, apacheFolder, caddy, ini, nginx, nginxVar } from '../../src/main/config/quote'
import type { ServerInput } from '../../src/main/config/types'
import { manualConfig, missingInclude, onlyAddressDenied, parseConfigError, phpLoadErrors, phpSyntaxError } from '../../src/main/config/user-files'

const project = (extra: object = {}): Project =>
  projectSchema.parse({
    schema: 1, id: 'shop', name: 'Shop', root: '/sites/shop', mode: 'php', php: { line: '8.3', workers: 5 },
    server: { type: 'nginx', port: 20_000 }, web: {}, hostnames: ['shop.test'], https: 'redirect', hosts_mode: 'keep', ...extra,
  })
const input = (p: Project, extra: Partial<ServerInput> = {}): ServerInput => ({
  project: p, platform: 'linux', configDir: '/d/c', userDir: '/d/c/user', runDir: '/d/r', logDir: '/d/l', php: { socket: '/d/r/fpm.sock' }, tls: null, ipv6: new Set(), router: { http: 80, https: 443 }, ...extra,
})
const build: PhpBuild = {
  path: '/b/php', version: '8.3.1', php: '/b/php/bin/php', fpm: '/b/php/sbin/php-fpm', cgi: null, extDir: '/b/php/ext',
  extensions: [
    { name: 'xdebug', type: 'zend', file: 'ext/xdebug.so' },
    { name: 'opcache', type: 'zend', file: 'ext/opcache.so', default: true },
    { name: 'intl', type: 'php', file: 'ext/intl.so', default: true },
    { name: 'redis', type: 'php', file: 'ext/redis.so' },
    { name: 'openssl', type: 'builtin' },
  ],
}
const php = (p: Project) => ({ project: p, build, platform: 'linux' as const, customDir: '/d/c/extensions', runDir: '/d/r', logDir: '/d/l', cafile: null, mail: { exe: '/a b/webstack', mark: '/d/r/shop' }, timezone: 'Europe/Rome' })

describe('quoting', () => {
  it('escapes values', () => {
    expect(nginx('a "b" \\c $d')).toBe('"a \\"b\\" \\\\c $d"')
    expect(nginxVar('a$b')).toBe('"a${webstack_dollar}b"')
    expect(ini('a "b" ${c}')).toBe(`'a "b" \${c}'`)
    expect(ini(`it's "x"`)).toBe('"it\'s \\"x\\""')
    expect(() => ini("it's ${x}")).toThrow()
    for (const f of [nginx, nginxVar, ini]) expect(() => f('a\nb')).toThrow(/control/)
  })
})

describe('nginx', () => {
  it('keeps the managed values out of the main file (WEB-33)', () => {
    const files = nginxConfig(input(project()))
    expect(files['managed-server.conf']).toContain('listen 127.0.0.1:20000;')
    expect(files['managed-http.conf']).toContain('unix:/d/r/fpm.sock')
    expect(files['nginx.conf']).not.toMatch(/20000|fpm\.sock/)
  })
  it('makes a pool of php-cgi workers on Windows', () => {
    const p = project({ root: 'C:\\sites\\shop' })
    const files = nginxConfig(input(p, { platform: 'win32', logDir: 'C:\\d\\l', php: { ports: [21_000, 21_001] } }))
    expect(files['managed-http.conf']).toMatch(/server 127\.0\.0\.1:21000 .*\n.*server 127\.0\.0\.1:21001 /)
    expect(files['nginx.conf']).toMatch(/root "C:\/sites\/shop/)
    expect(files['nginx.conf']).not.toContain('/dev/')
  })
  it('keeps the addresses of the processes out of the main file (WEB-33)', () => {
    const vite = { id: 'vite', name: 'Vite', kind: 'process', cmd: 'vite', serves_http: { port: 20_001 } }
    const p = project({ mode: 'proxy', proxy_command: 'vite', commands: [vite], web: { proxy_routes: [{ path: '/a', command: 'vite' }, { path: '/b', port: 9000 }] } })
    for (const [ipv6, first] of [[new Set<string>(), '127.0.0.1'], [new Set(['vite']), '[::1]']] as const) {
      const nginx = nginxConfig(input(p, { ipv6 }))
      expect(nginx['nginx.conf']).not.toMatch(/20001|9000/)
      expect(nginx['managed-http.conf']).toContain(`upstream webstack_app {\n    server ${first}:20001 `)
      const apache = apacheConfig(input(p, { ipv6 }), '/m')
      expect(apache['httpd.conf']).not.toMatch(/20001|9000/)
      expect(apache['managed.conf']).toContain(`Define webstack_app ${first}:20001\nDefine webstack_route_0 ${first}:20001\nDefine webstack_route_1 localhost:9000\n`)
    }
  })
})

describe('config of the user', () => {
  it('finds a manual config without the managed files (WEB-33)', () => {
    const main = manualConfig('nginx', nginxConfig(input(project()))['nginx.conf']!)
    expect(main).toMatch(/^# The user owns this file/)
    expect(main).not.toContain('Changes in this file are lost')
    expect(missingInclude('nginx', main)).toBeNull()
    expect(missingInclude('nginx', main.replace(/^ *include .*managed-server/m, '# $&'))).toContain('"managed-server.conf"')
    expect(missingInclude('nginx', 'http { include managed-http.conf; server { include C:/d/managed-server.conf; } }')).toBeNull()
    expect(missingInclude('nginx', 'include unmanaged-http.conf;')).toContain('address of PHP')
    const httpd = manualConfig('apache', apacheConfig(input(project()), '/m')['httpd.conf']!)
    expect(missingInclude('apache', httpd)).toBeNull()
    expect(missingInclude('apache', httpd.replace(/^Include .*managed.*$/m, ''))).toContain('"managed.conf"')
  })
  it('reads the place of an error (WEB-35)', () => {
    expect(parseConfigError('nginx: [emerg] unknown directive "x" in C:/a b/server.conf:12\nnginx: configuration file x test failed\n')).toEqual({
      message: 'unknown directive "x"', file: 'C:/a b/server.conf', line: 12,
    })
    expect(parseConfigError('2026/12/21 10:00:00 [emerg] 7#7: open() "/x" failed (2: No such file) in /a.conf:3\n')).toMatchObject({ line: 3 })
    expect(parseConfigError('nginx: [emerg] no "events" section in configuration\n')).toEqual({ message: 'no "events" section in configuration', file: null, line: null })
    expect(parseConfigError("AH00526: Syntax error on line 4 of /a b/server.conf:\nInvalid command 'x', perhaps misspelled\n")).toEqual({
      message: "Invalid command 'x', perhaps misspelled", file: '/a b/server.conf', line: 4,
    })
    expect(parseConfigError('something else\n')).toEqual({ message: 'something else', file: null, line: null })
    expect(phpSyntaxError("PHP:  syntax error, unexpected '(' in /a b/php.ini on line 3\nWarning: x")).toEqual({ message: "syntax error, unexpected '('", file: '/a b/php.ini', line: 3 })
    expect(phpSyntaxError('Warning: Unable to load x in Unknown on line 0')).toBeNull()
  })

  it('finds the extensions that PHP did not load (PHP-12)', () => {
    const missing = `/b/lib/libstdc++.so.6: version \`GLIBCXX_3.4.32' not found (required by /d/x.so)`
    const at = ' in Unknown on line 0'
    expect(phpLoadErrors(`\nWarning: PHP Startup: Unable to load dynamic library '/d/x.so' (tried: /d/x.so (${missing}), /b/ext//d/x.so.so (/b/ext//d/x.so.so: cannot open shared object file: No such file or directory))${at}\n`))
      .toEqual([`x.so does not load: ${missing}`])
    expect(phpLoadErrors(`PHP Warning:  PHP Startup: Unable to load dynamic library 'C:/d/php_x.dll' - The specified module could not be found.\r\n${at}\r\n`))
      .toEqual(['php_x.dll does not load: The specified module could not be found.'])
    const api = 'x: Unable to initialize module\nModule compiled with module API=20230831\nPHP    compiled with module API=20170718\nThese options need to match'
    // PHP 7 writes it to the log and to the output.
    expect(phpLoadErrors(`PHP Warning:  PHP Startup: ${api}\n${at}\n\nWarning: PHP Startup: ${api}\n${at}\n`)).toEqual([api])
    expect(phpLoadErrors(`Failed loading /d/x.so:  /d/x.so: file too short\n/d/y.so doesn't appear to be a valid Zend extension\n`))
      .toEqual(['x.so does not load: /d/x.so: file too short', "/d/y.so doesn't appear to be a valid Zend extension"])
    expect(phpLoadErrors(`Warning: Module "x" is already loaded${at}\nWarning: Xdebug MUST be loaded as a Zend extension${at}`)).toHaveLength(2)
    expect(phpLoadErrors(`Warning: PHP Startup: Invalid date.timezone value 'x'${at}\nPHP:  syntax error, unexpected '(' in /a/php.ini on line 3\n`)).toEqual([])
  })

  it('knows when nginx could not check only the address (WEB-24)', () => {
    const address = '127.0.0.1:20000'
    const denied = `nginx: the configuration file x syntax is ok\nnginx: [emerg] bind() to ${address} failed (10013: denied)\nnginx: configuration file x test failed\n`
    expect(onlyAddressDenied(denied, address)).toBe(true)
    expect(onlyAddressDenied(denied, '127.0.0.1:2000')).toBe(false)
    expect(onlyAddressDenied(denied.replace('10013', '10049'), address)).toBe(false)
    expect(onlyAddressDenied(`nginx: [emerg] unknown directive "x" in a:1\n${denied}`, address)).toBe(false)
    expect(onlyAddressDenied('nginx: configuration file x test failed\n', address)).toBe(false)
  })
})

describe('project rules for server configs', () => {
  it('refuses paths that the server cannot load', () => {
    const web = (w: object) => projectSchema.safeParse({ ...project(), web: w }).success
    expect(web({ proxy_routes: [{ path: '/', port: 1 }] })).toBe(false)
    expect(web({ proxy_routes: [{ path: '/api', port: 1 }, { path: '/api/', port: 2 }] })).toBe(false)
    expect(web({ redirects: [{ from: '/a', to: '/b' }, { from: '/a', to: '/c' }] })).toBe(false)
    expect(web({ proxy_routes: [{ path: '/api', port: 1 }, { path: '/ws', port: 2 }] })).toBe(true)
  })
})

describe('PHP', () => {
  it('loads the wanted extensions, Xdebug last', () => {
    const names = (e: object) => activeExtensions(project({ php: { line: '8.3', workers: 1, extensions: e } }), build).map((x) => x.name)
    expect(names({})).toEqual(['opcache', 'intl'])
    expect(names({ xdebug: true, redis: true, intl: false, openssl: false })).toEqual(['opcache', 'redis', 'xdebug'])
  })
  it('loads the custom extensions of its line after those of the build (PHP-12)', () => {
    const e = (id: string, extra: object = {}) => ({ id, file: `${id}.so`, type: 'php', line: '8.3', ...extra })
    const custom_extensions = [e('a'), e('b', { type: 'zend' }), e('c', { on: false }), e('d', { line: '8.4' })]
    const ini = phpIni(php(project({ php: { line: '8.3', workers: 1, custom_extensions } })), 'web')
    expect(ini.match(/^(zend_)?extension = .*$/gm)?.slice(-2)).toEqual([
      `extension = '${join('/d/c/extensions/a/a.so')}'`, `zend_extension = '${join('/d/c/extensions/b/b.so')}'`,
    ])
    expect(projectSchema.safeParse(project({ php: { line: '8.3', workers: 1, custom_extensions: [e('a')] } })).success).toBe(true)
    expect(() => project({ php: { line: '8.3', workers: 1, custom_extensions: [e('a', { file: '../a.so' })] } })).toThrow()
  })
  it('sets the upload limits together (WEB-40)', () => {
    const p = project({ web: { max_upload_mb: 100 } })
    expect(phpIni(php(p), 'web')).toMatch(/upload_max_filesize = 100M\npost_max_size = 108M/)
    expect(nginxConfig(input(p))['nginx.conf']).toContain('client_max_body_size 108m;')
  })
  it('has no time limit on the command line (PHP-8)', () => {
    expect(phpIni(php(project()), 'web')).toContain('max_execution_time = 60')
    expect(phpIni(php(project()), 'cli')).toContain('max_execution_time = 0')
  })
  it('blocks mail() without Mailpit, but the user can set a mail program', () => {
    expect(phpIni(php(project()), 'web')).toMatch(/^sendmail_path = '"\/a b\/webstack" block-mail "\/d\/r\/shop" ".*l.*php-error.log" -t'$/m)
    const windows = { ...php(project()), platform: 'win32' as const, logDir: 'C:\\l', mail: { exe: 'C:\\a b\\webstack.exe', mark: 'C:\\r\\shop' } }
    expect(phpIni(windows, 'cli')).toMatch(/^sendmail_path = '"C:\\a b\\webstack.exe" block-mail "C:\\r\\shop" "C:\\l.php-error.log" -t'$/m)
    const own = project({ php: { line: '8.3', workers: 1, settings: { sendmail_path: '/my/mailer -t' } } })
    expect(phpIni(php(own), 'web').match(/^sendmail_path = .*$/gm)?.at(-1)).toBe("sendmail_path = '/my/mailer -t'")
  })
  it('writes only known FPM entries for old versions', () => {
    const conf = (version: string) => fpmConfig({ ...php(project()), build: { ...build, version } }, '/s')
    expect(conf('7.2.34')).not.toContain('decorate')
    expect(conf('7.3.0')).toContain('decorate_workers_output = no')
  })
})

describe('Caddy', () => {
  it('escapes values', () => {
    expect(caddy('/a "b"\\c')).toBe('`/a "b"\\c`')
    expect(caddy('/a`b"\\c')).toBe('"/a`b\\"\\c"')
    expect(() => caddy('/a`\\"b')).toThrow('cannot be written')
    expect(() => caddy('/a`b\\')).toThrow('cannot be written')
  })
})

describe('Apache', () => {
  it('escapes values', () => {
    expect(apacheFolder('/a [b]/c*?\\d "e"')).toBe('"/a ?b?/c???d \\"e\\""')
    expect(apache('a "b" \\c $d ${E}')).toBe('"a \\"b\\" \\\\c $d ${webstack_dollar}{E}"')
  })

  it('has the controlled values in a separate file (WEB-33)', () => {
    const files = apacheConfig(input(project()), '/b/modules')
    expect(Object.keys(files)).toEqual(['httpd.conf', 'managed.conf', 'mime.types'])
    expect(files['httpd.conf']).toMatch(/^Include ".*managed\.conf"$/m)
    expect(files['httpd.conf']).not.toMatch(/20000|fpm\.sock/)
    expect(files['managed.conf']).toContain('Listen 127.0.0.1:20000')
    expect(files['managed.conf']).toContain('SetHandler "proxy:unix:/d/r/fpm.sock|fcgi://localhost"')
  })

  it('has a second port for HTTPS requests', () => {
    const tls = { port: 20_009, cert: '/c/cert.pem', key: '/c/key.pem', fingerprint: 'abc' }
    const files = apacheConfig(input(project(), { tls }), '/b/modules')
    expect(files['managed.conf']).toMatch(/^Listen 127\.0\.0\.1:20009$/m)
    expect(files['managed.conf']).toContain('SSLCertificateFile "/c/cert.pem"')
    expect(files['httpd.conf']).toContain('mod_ssl.so')
    expect(apacheConfig(input(project()), '/b/modules')['httpd.conf']).not.toContain('mod_ssl.so')
  })

  it('uses files and a balancer on Windows', () => {
    const p = project({ root: 'C:\\Sites\\shop' })
    const files = apacheConfig(input(p, { platform: 'win32', logDir: 'C:\\W\\logs', php: { ports: [20_001, 20_002] } }), 'C:\\W\\modules')
    const main = files['httpd.conf']!
    expect(main).not.toMatch(/\/dev\/|unixd|mpm_event/)
    expect(main).toMatch(/ErrorLog "C:\/W\/logs\/apache-error\.log"/)
    expect(main).toContain('LoadModule rewrite_module "C:/W/modules/mod_rewrite.so"')
    expect(files['managed.conf']).toContain('BalancerMember "fcgi://127.0.0.1:20002" max=1 retry=0')
    expect(files['managed.conf']).toContain('SetHandler "proxy:balancer://webstack_php/"')
  })
})
