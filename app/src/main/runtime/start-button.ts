// The "Start" button on the page of a stopped project (WEB-7). The front
// router sends the request of the button to this server.
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { HTML_HEADERS, startFailedPage } from '../config/pages'
import { START_HEADERS, type StartTarget } from '../config/types'

/** After this time, the browser gets the page of a project that starts. */
const WAIT_MS = 2000

export class StartButton {
  /** Where the router sends the requests, null if the button does not work. */
  target: StartTarget | null = null
  /** Only the router knows it, so a website cannot use the port directly. */
  private readonly key = randomBytes(32).toString('hex')
  private server: Server | null = null

  /** `start` starts the project with this ID. */
  constructor(
    private readonly start: (id: string) => Promise<void>,
    private readonly wait = WAIT_MS,
  ) {}

  async listen(): Promise<void> {
    const server = createServer((req, res) => void this.answer(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    this.server = server
    this.target = { port: (server.address() as AddressInfo).port, key: this.key }
  }

  close(): void {
    this.target = null
    this.server?.close()
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume()
    const id = req.headers[START_HEADERS.project]
    if (req.method !== 'POST' || req.headers[START_HEADERS.key] !== this.key || typeof id !== 'string') {
      return void res.writeHead(404).end()
    }
    const origin = ownOrigin(req)
    if (!origin) return void res.writeHead(403).end()
    try {
      await Promise.race([this.start(id), sleep(this.wait)])
    } catch {
      return void res.writeHead(500, HTML_HEADERS).end(startFailedPage())
    }
    res.writeHead(303, { location: page(req, origin), 'cache-control': 'no-store' }).end()
  }
}

/**
 * The origin of the page that sent the request, or null if this is not a page
 * of the project. A different website can send a form to the hostname of the
 * project, but it cannot change the `Origin` header.
 */
function ownOrigin(req: IncomingMessage): string | null {
  const url = parse(req.headers.origin)
  return url && /^https?:$/.test(url.protocol) && url.host === parse(`${url.protocol}//${req.headers.host}`)?.host ? url.origin : null
}

/** The page with the button. The browser loads it again. */
function page(req: IncomingMessage, origin: string): string {
  const url = parse(req.headers.referer)
  return url?.origin === origin ? url.href : `${origin}/`
}

function parse(url: string | undefined): URL | null {
  return url && URL.canParse(url) ? new URL(url) : null
}
