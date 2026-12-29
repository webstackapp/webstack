// Apache config of one project (functional spec 7.2 to 7.4). It has the same
// form settings as the nginx config, and reads `.htaccess` files (WEB-23).
import { join } from 'node:path'
import { MAIN_CONFIG } from '@shared/config-file'
import { COMPRESSIBLE, mimeLines } from './mime'
import { apache as q, apacheFolder, apacheRegex, slashes } from './quote'
import { GENERATED, POST_EXTRA_MB, type ConfigFiles, type PhpAddress, type ServerInput, type TlsPort } from './types'
import { APP, downPage, routeName, upstreams } from './upstreams'
import { SERVER_SNIPPET, TOP_SNIPPET } from './user-files'

export const APACHE_MAIN = MAIN_CONFIG.apache

/** For the generated config and for usual `.htaccess` files. */
const MODULES = [
  'access_compat', 'alias', 'auth_basic', 'authn_core', 'authn_file', 'authz_core', 'authz_host', 'authz_user',
  'autoindex', 'deflate', 'dir', 'env', 'expires', 'filter', 'headers', 'log_config', 'mime', 'negotiation', 'proxy',
  'proxy_http', 'remoteip', 'rewrite', 'setenvif',
]
const UNIX_MODULES = ['mpm_event', 'unixd']
const PHP_MODULES = ['proxy_fcgi']
const BALANCER_MODULES = ['slotmem_shm', 'proxy_balancer', 'lbmethod_bybusyness']

/** `modules` is the folder with the `mod_*.so` files. */
export function apacheConfig(input: ServerInput, modules: string): ConfigFiles {
  return {
    [APACHE_MAIN]: main(input, slashes(modules, input.platform)),
    'managed.conf': managed(input),
    'mime.types': `# ${GENERATED}\n${mimeLines().join('\n')}\n`,
  }
}

/** The values that the app must control, also in manual mode (WEB-33). */
function managed(input: ServerInput): string {
  const { project, php, tls } = input
  const lines = [
    `# ${GENERATED}`,
    `Listen 127.0.0.1:${project.server.port}`,
    '# Apache uses the scheme in its own redirects, for example to add a last slash.',
    `ServerName http://${project.hostnames[0]}`,
    ...(tls ? tlsHost(tls, input) : []),
    // Development servers can listen on IPv4 or only on IPv6. Apache tries both addresses of localhost.
    ...upstreams(input).map(({ name, host, port }) => `Define ${name} ${host ?? 'localhost'}:${port}`),
  ]
  if (php) {
    if ('ports' in php) {
      lines.push(
        '<Proxy "balancer://webstack_php">',
        // A php-cgi worker takes one request at a time.
        ...php.ports.map((p) => `    BalancerMember "fcgi://127.0.0.1:${p}" max=1 retry=0`),
        '    ProxySet lbmethod=bybusyness',
        '</Proxy>',
      )
    }
    lines.push(
      '<FilesMatch "\\.php$">',
      '    <If "-f %{REQUEST_FILENAME}">',
      `        SetHandler ${q(handler(php, input.platform))}`,
      '    </If>',
      '</FilesMatch>',
      ...phpEnv(php, input),
    )
  }
  return lines.join('\n') + '\n'
}

/**
 * The front router sends HTTPS requests here. The host has the settings of the
 * main server; only rewrite rules need a directive for that.
 */
function tlsHost({ port, cert, key, fingerprint }: TlsPort, { project, platform }: ServerInput): string[] {
  const path = (p: string) => q(slashes(p, platform))
  return [
    `Listen 127.0.0.1:${port}`,
    `# Certificate ${fingerprint}`,
    `<VirtualHost 127.0.0.1:${port}>`,
    `    ServerName https://${project.hostnames[0]}`,
    '    RewriteOptions Inherit',
    '    SSLEngine On',
    `    SSLCertificateFile ${path(cert)}`,
    `    SSLCertificateKeyFile ${path(key)}`,
    '</VirtualHost>',
  ]
}

function handler(php: PhpAddress, platform: NodeJS.Platform): string {
  if ('socket' in php) return `proxy:unix:${php.socket}|fcgi://localhost`
  // The file name comes next. On Windows it does not start with a slash.
  return `proxy:balancer://webstack_php${platform === 'win32' ? '/' : ''}`
}

/** The front router ends HTTPS. PHP must see the original values (WEB-4). */
function phpEnv(php: PhpAddress, { router, project, platform }: ServerInput): string[] {
  const https = `"req('X-Forwarded-Proto') == 'https'"`
  const root = apacheRegex(slashes(join(project.root, project.web.document_root), platform)).replaceAll('#', '\\x23')
  const anyFolder = platform === 'win32' ? '[a-z]:' : ''
  return [
    `ProxyFCGISetEnvIf "true" SERVER_PORT ${router.http}`,
    'ProxyFCGISetEnvIf "true" REQUEST_SCHEME http',
    `ProxyFCGISetEnvIf ${https} SERVER_PORT ${router.https}`,
    `ProxyFCGISetEnvIf ${https} REQUEST_SCHEME https`,
    'ProxyFCGISetEnvIf "true" !webstack_dollar',
    'ProxyFCGISetEnvIf "true" !webstack_percent',
    ...('ports' in php ? balancerEnv(root) : []),
    // Apache sends a file name with `%20` for a space, and a balancer adds the
    // query. The name of the project folder can also have a question mark.
    `ProxyFCGISetEnvIf ${fileMatch(`${platform === 'win32' ? '/?' : ''}((?:${root}|${anyFolder})/[^?]*\\.php)`)} SCRIPT_FILENAME "$1"`,
  ]
}

const fileMatch = (pattern: string): string =>
  q(`unescape(reqenv('SCRIPT_FILENAME')) =~ m#^(?:proxy:[a-z]+://[^/]*)?${pattern}#i`)

/**
 * With a balancer, Apache before 2.4.62 puts the file name in PATH_INFO, and
 * SCRIPT_NAME has the path of the request or nothing. These lines give PHP the
 * same values as without a balancer, and keep the correct values of a newer
 * Apache. `root` is the document root as a regular expression.
 */
function balancerEnv(root: string): string[] {
  return [
    `ProxyFCGISetEnvIf ${q("-z reqenv('SCRIPT_NAME') || reqenv('SCRIPT_NAME') =~ m#\\.php/#")} !PATH_INFO`,
    'ProxyFCGISetEnvIf "true" !PATH_TRANSLATED',
    `ProxyFCGISetEnvIf ${q("reqenv('SCRIPT_NAME') =~ m#^/.*?\\.php(/.*)$#")} PATH_INFO "$1"`,
    `ProxyFCGISetEnvIf ${fileMatch(`/?${root}(/[^?]*\\.php)`)} SCRIPT_NAME "$1"`,
  ]
}

function main(input: ServerInput, modules: string): string {
  const { project, configDir, userDir, runDir, logDir, platform, php, tls } = input
  const web = project.web
  const windows = platform === 'win32'
  const path = (...p: string[]) => q(slashes(join(...p), platform))
  const load = [
    ...(windows ? [] : UNIX_MODULES),
    ...MODULES,
    ...(tls ? ['ssl'] : []),
    ...(php ? PHP_MODULES : []),
    ...(php && 'ports' in php ? BALANCER_MODULES : []),
  ]
  const bodyLimit = (web.max_upload_mb + POST_EXTRA_MB) * 1024 * 1024

  return `# ${GENERATED}
Define webstack_dollar "$"
ServerRoot ${path(runDir)}
DefaultRuntimeDir ${path(runDir)}
PidFile ${path(runDir, 'httpd.pid')}

${load.map((m) => `<IfModule !${m}_module>\n    LoadModule ${m}_module ${q(`${modules}/mod_${m}.so`)}\n</IfModule>`).join('\n')}

Include ${path(configDir, 'managed.conf')}

Include ${path(userDir, 'apache', TOP_SNIPPET)}

UseCanonicalName Off
ServerTokens Prod
ServerSignature Off
TraceEnable Off
EnableMMAP Off
${windows ? 'ThreadsPerChild 64\n' : EVENT}
# The companion rotates what Apache writes to stdout and stderr.
ErrorLog ${windows ? path(logDir, 'apache-error.log') : '"/dev/stderr"'}
LogLevel ${web.error_log_level}
LogFormat "%a - [%{%Y-%m-%dT%H:%M:%S%z}t] \\"%r\\" %>s %b \\"%{Referer}i\\" \\"%{User-Agent}i\\" %{ms}Tms" webstack
${web.access_log ? `CustomLog ${windows ? path(logDir, 'apache-access.log') : '"/dev/stdout"'} webstack\n` : ''}
TypesConfig ${path(configDir, 'mime.types')}
AddDefaultCharset utf-8
AddCharset utf-8 .css .csv .js .md .mjs .xml

# The front router ends HTTPS and sends the original values (WEB-4).
RemoteIPHeader X-Forwarded-For
RemoteIPInternalProxy 127.0.0.1
SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on

TimeOut ${web.timeout_s}
ProxyTimeout ${web.timeout_s}
LimitRequestBody ${bodyLimit}
AllowEncodedSlashes NoDecode
${web.compression ? `AddOutputFilterByType DEFLATE text/html ${COMPRESSIBLE.join(' ')}\n` : ''}
${web.headers.map((h) => `Header always set ${h.name} ${q(h.value.replaceAll('%', '%%'))}\n`).join('')}${web.cors ? CORS : ''}
SetEnvIf Request_URI "^" webstack_dollar=$ webstack_percent=%
RewriteEngine On
# LimitRequestBody does not apply to PHP.
RewriteCond %{HTTP:Content-Length} -gt${bodyLimit}
RewriteRule ^ - [R=413,L]
${web.cors ? CORS_PREFLIGHT : ''}${redirects(input)}${proxies(input)}
<Directory "/">
    AllowOverride None
    Require all denied
</Directory>

${project.mode === 'proxy' ? `DocumentRoot ${path(runDir)}\n` : files(input)}
Include ${path(userDir, 'apache', SERVER_SNIPPET)}
`
}

function files({ project, platform }: ServerInput): string {
  const web = project.web
  const root = slashes(join(project.root, web.document_root), platform)
  const front = project.mode === 'php' && web.url_handling !== 'none'
  return `# Hidden files, such as .env and .git.
RedirectMatch 404 "/\\.(?!well-known(/|$))"
${project.mode === 'php' ? '' : '# This project does not run PHP. Do not send the source code.\nRedirectMatch 404 "\\.php(/|$)"\n'}
DocumentRoot ${q(root)}
<Directory ${apacheFolder(root)}>
    Options FollowSymLinks${web.directory_listing ? ' Indexes' : ''}
    AllowOverride All
    Require all granted
    DirectoryIndex ${web.index.filter((f) => project.mode === 'php' || !f.endsWith('.php')).join(' ') || 'index.html'}
${front ? FRONT_CONTROLLER : ''}</Directory>
`
}

/** A project with its own rewrite rules in `.htaccess` uses those. */
const FRONT_CONTROLLER = `    RewriteEngine On
    RewriteCond %{REQUEST_FILENAME} !-f
    RewriteCond %{REQUEST_FILENAME} !-d
    RewriteCond %{REQUEST_URI} !\\.php(/|$)
    RewriteRule ^ /index.php [L,NS]
`

const EVENT = `
StartServers 1
ServerLimit 4
ThreadsPerChild 32
MaxRequestWorkers 128
MinSpareThreads 8
MaxSpareThreads 64
`

function redirects({ project }: ServerInput): string {
  return project.web.redirects
    .map((r) => {
      // Apache compares the decoded path.
      let from = r.from
      try {
        from = decodeURIComponent(r.from)
      } catch {
        // Not valid encoding: compare as it is.
      }
      // Variables hold the signs, because Apache does not remove the backslash of `\$`.
      const to = r.to.replace(/[$%]/g, (c) => `%{ENV:webstack_${c === '$' ? 'dollar' : 'percent'}}`)
      return `RewriteRule ${q(`^${apacheRegex(from)}$`)} ${q(to)} [R=${r.status},L,NE,QSD]\n`
    })
    .join('')
}

function proxies({ project }: ServerInput): string {
  const routes = project.web.proxy_routes
    .map((r, i) => ({ base: r.path.replace(/\/+$/, ''), name: routeName(i) }))
    // Apache uses the first path that matches, nginx the longest one.
    .sort((a, b) => b.base.length - a.base.length)
  if (project.mode === 'proxy') routes.push({ base: '/', name: APP })
  if (!routes.length) return ''
  const pass = routes.map(({ base, name }) => {
    const target = q(`http://@${base}`).replace('@', `\${${name}}`)
    return `ProxyPass ${q(base)} ${target} upgrade=websocket nocanon retry=0 flushpackets=on\n`
  })
  // Apache makes the answer 503 if nothing listens, and 502 if the program ends the connection.
  const down = project.mode === 'proxy' ? [502, 503].map((s) => `ErrorDocument ${s} ${q(downPage(project))}\n`) : []
  return `ProxyPreserveHost On\nRequestHeader unset X-Forwarded-Host\n${pass.join('')}${down.join('')}`
}

const CORS = `Header always set Access-Control-Allow-Origin "*"
Header always set Access-Control-Allow-Methods "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS" "expr=-n req('Access-Control-Request-Method')"
Header always set Access-Control-Allow-Headers "expr=%{req:Access-Control-Request-Headers}" "expr=-n req('Access-Control-Request-Headers')"
`

const CORS_PREFLIGHT = `RewriteCond %{REQUEST_METHOD} =OPTIONS
RewriteCond %{HTTP:Access-Control-Request-Method} .
RewriteRule ^ - [R=204,L]
`
