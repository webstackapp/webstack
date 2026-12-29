// Config of the front router (functional spec 7.1, architecture.md 8.2).
import { caddy as q, slashes } from './quote'
import { HTML_HEADERS, START_PATH, startingPage, stoppedPage, unknownPage, unreachablePage } from './pages'
import { GENERATED, START_HEADERS, type StartTarget } from './types'

export interface RouterSite {
  id: string
  /** Display name of the project. */
  name: string
  hostnames: string[]
  https: 'off' | 'both' | 'redirect'
  /** Certificate files, absolute. Without them the site has no HTTPS. */
  cert: { cert: string; key: string } | null
  /** The project starts now, so `server` is null. */
  starting: boolean
  /** The project server, null if the project does not run. */
  server: {
    name: string
    port: number
    /** The port for HTTPS requests, if the server must see TLS. */
    tls: number | null
  } | null
  /** The processes with their own hostname. */
  processes: { name: string; hostname: string; address: string }[]
}

/**
 * Where the router listens. `sockets` are loopback sockets that the helper
 * opened. Without them Caddy opens the ports itself.
 */
export interface RouterListen {
  http: number
  https: number
  /** The system has `::1`. */
  ipv6: boolean
  sockets?: { fd: number; port: number }[]
}

/**
 * Where Caddy takes a new config: a Unix socket, or on Windows a loopback port.
 * Caddy refuses a request on the port without `secret` as its Host.
 */
export type RouterAdmin = { socket: string } | { port: number; secret: string }

export interface RouterInput {
  platform: NodeJS.Platform
  admin: RouterAdmin
  /** Folder for the files of Caddy. */
  storage: string
  listen: RouterListen
  /** Gets the requests of the "Start" button, null if the pages have no button. */
  start: StartTarget | null
  sites: RouterSite[]
}

export function caddyfile(input: RouterInput): string {
  const { platform, admin, storage, listen, start, sites } = input
  const { sockets } = listen
  const bind = (port: number): string[] =>
    sockets ? [`bind ${sockets.filter((s) => s.port === port).map((s) => `fd/${s.fd}`).join(' ')}`] : []
  const http = bind(listen.http)
  const https = bind(listen.https)

  const blocks = sites.flatMap((site) => [
    ...hosts(site, site.hostnames, (https) => serve(site, start, https)),
    ...site.processes.flatMap((p) => hosts(site, [p.hostname], () => (site.server ? serveProcess(site, p) : stopped(site, start)))),
  ])

  function hosts(site: RouterSite, hostnames: string[], answer: (https: boolean) => string[]): string[] {
    const tls = site.https !== 'off' && site.cert
    const addresses = (scheme: string) => hostnames.map((h) => `${scheme}://${h}`).join(', ')
    const port = listen.https === 443 ? '' : `:${listen.https}`
    // Not a permanent redirect: browsers keep those, and the mode can change (WEB-6).
    const redirect = tls && site.https === 'redirect' ? [`redir https://{host}${port}{uri} 307`] : null
    const out = [block(addresses('http'), [...http, ...(redirect ?? answer(false))])]
    if (tls) {
      const files = [tls.cert, tls.key].map((f) => q(slashes(f, platform)))
      out.push(block(addresses('https'), [...https, `tls ${files.join(' ')}`, ...answer(true)]))
    }
    return out
  }

  return `# ${GENERATED}
${block('', [
  'socket' in admin ? `admin ${q(`unix/${admin.socket}|0600`)}` : block(`admin 127.0.0.1:${admin.port}`, [`origins ${admin.secret}`]).trimEnd(),
  'persist_config off',
  'skip_install_trust',
  `storage file_system ${q(slashes(storage, platform))}`,
  // The companion makes the certificates.
  'auto_https off',
  // Not used. Without it, Caddy selects its own CA for a name such as
  // `shop.localhost`, makes it, and adds it to the stores of the system. The
  // option `skip_install_trust` does not prevent this.
  'cert_issuer acme',
  `http_port ${listen.http}`,
  `https_port ${listen.https}`,
  ...(sockets ? [] : [`default_bind 127.0.0.1${listen.ipv6 ? ' [::1]' : ''}`]),
  'servers {\n\tprotocols h1 h2\n}',
])}
${blocks.join('\n')}
# Hostnames that no project uses (WEB-8).
${block('http://', [...http, ...page(unknownPage(), 404)])}`
}

function serve(site: RouterSite, start: StartTarget | null, https: boolean): string[] {
  if (!site.server) return stopped(site, start)
  const { port, tls } = site.server
  // The wait covers a restart of the project server.
  const options = ['lb_try_duration 1s']
  // The connection does not leave this computer, so the name in the certificate does not matter.
  if (https && tls) options.push(block('transport http', ['tls_insecure_skip_verify', 'versions 1.1']).trimEnd())
  return [
    block(`reverse_proxy ${https && tls ? `https://127.0.0.1:${tls}` : `127.0.0.1:${port}`}`, options).trimEnd(),
    block('handle_errors', page(unreachablePage(site.name, site.server.name), 502)).trimEnd(),
  ]
}

/**
 * The pages of the project load scripts from this hostname, so it accepts their
 * origins. The process does not know them, and can have a wrong answer.
 */
function serveProcess(site: RouterSite, { name, address }: RouterSite['processes'][number]): string[] {
  const origins = site.hostnames.map((h) => h.replaceAll('.', '\\.')).join('|')
  return [
    `@page header_regexp Origin ${q(`^https?://(${origins})(:[0-9]+)?$`)}`,
    block('header @page', ['Access-Control-Allow-Origin {http.request.header.Origin}', '+Vary Origin', 'defer']).trimEnd(),
    block(`reverse_proxy ${address}`, ['lb_try_duration 1s']).trimEnd(),
    block('handle_errors', page(unreachablePage(site.name, name), 502)).trimEnd(),
  ]
}

function stopped(site: RouterSite, start: StartTarget | null): string[] {
  const text = page(site.starting ? startingPage(site.name) : stoppedPage(site.name, start !== null), 503)
  if (!start) return text
  // Also while the project starts: the browser can still show the old page with the button.
  const headers = [`header_up ${START_HEADERS.project} ${q(site.id)}`, `header_up ${START_HEADERS.key} ${start.key}`]
  return [
    block('@start', ['method POST', `path ${START_PATH}`]).trimEnd(),
    block('handle @start', [block(`reverse_proxy 127.0.0.1:${start.port}`, headers).trimEnd()]).trimEnd(),
    block('handle', text).trimEnd(),
  ]
}

function page(html: string, status: number): string[] {
  return [
    ...Object.entries(HTML_HEADERS).map(([name, value]) => `header ${name} "${value}"`),
    `respond ${q(html)} ${status}`,
  ]
}

function block(head: string, lines: string[]): string {
  const body = lines.map((l) => l.replace(/^(?=.)/gm, '\t')).join('\n')
  return `${head ? `${head} ` : ''}{\n${body}\n}\n`
}
