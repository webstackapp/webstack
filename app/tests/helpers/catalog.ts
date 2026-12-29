// A signed test catalog on a local server. The programs of `cargo test` sign
// it, and only a debug build of the companion accepts its key.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const exe = process.platform === 'win32' ? '.exe' : ''
const debug = join(import.meta.dirname, '../../../target/debug')
const SIGN = join(debug, 'examples', `sign_test_catalog${exe}`)
export const DEBUG_COMPANION = join(debug, `webstack${exe}`)
/** A program that stays up, for a build that is in use. */
export const TEST_CHILD = join(debug, `webstack-test-child${exe}`)
export const HAS_TEST_CATALOG = [SIGN, DEBUG_COMPANION, TEST_CHILD].every((p) => existsSync(p))

const PLATFORM = { darwin: 'darwin-arm64', win32: 'windows-x64' }[process.platform as string] ?? 'linux-x64'

export interface TestBuild {
  version: string
  revision?: number
  files: Record<string, string | Buffer>
  layout?: Record<string, unknown>
  extensions?: unknown[]
  /** The catalog has a wrong hash. */
  damaged?: boolean
}

export interface TestLine {
  package: string
  name: string
  kind: string
  line: string
  status?: string
  eol?: string
  reason?: string
  builds: TestBuild[]
}

/** A `tar.gz` with one top folder, as the vendors make them. */
export function archive(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as string)
    const head = Buffer.alloc(512)
    head.write(`top/${name}`, 0)
    head.write('0000755\0', 100)
    head.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    head.write('00000000000\0', 136)
    head.write('        0ustar\x0000', 148)
    head.write(head.reduce((n, b) => n + b, 0).toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(head, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

export class TestCatalog {
  private readonly files = new Map<string, Buffer>()
  private sequence = 0
  readonly url: string
  key = ''
  /** Requests for files whose name contains this text get no answer. */
  hold: string | null = null

  private constructor(
    private readonly dir: string,
    private readonly server: Server,
  ) {
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    server.on('request', (req, res) => {
      const name = (req.url ?? '').slice(1)
      if (this.hold !== null && name.includes(this.hold)) return
      const data = this.files.get(name)
      res.writeHead(data ? 200 : 404, { 'content-length': data?.length ?? 0 }).end(data)
    })
  }

  static async start(dir: string): Promise<TestCatalog> {
    const server = createServer().listen(0, '127.0.0.1')
    await new Promise((r) => server.once('listening', r))
    return new TestCatalog(dir, server)
  }

  /** The environment of the companion that uses this catalog. */
  get env(): Record<string, string> {
    return { WEBSTACK_TEST_CATALOG_URL: this.url, WEBSTACK_TEST_CATALOG_KEY: this.key }
  }

  async publish(lines: TestLine[], more: Record<string, unknown> = {}): Promise<void> {
    const packages = new Map<string, { id: string; kind: string; name: string; lines: unknown[] }>()
    for (const { package: id, kind, name, builds, ...line } of lines) {
      const pkg = packages.get(id) ?? { id, kind, name, lines: [] }
      packages.set(id, pkg)
      pkg.lines.push({ status: 'active', ...line, builds: builds.map((b) => this.build(id, b)) })
    }
    const file = join(this.dir, 'catalog.json')
    const catalog = {
      schema: 1, platform: PLATFORM, sequence: ++this.sequence,
      generated: '2026-12-01T00:00:00Z', expires: '2099-01-01T00:00:00Z',
      packages: [...packages.values()], ...more,
    }
    await writeFile(file, JSON.stringify(catalog))
    this.key = execFileSync(SIGN, [join(this.dir, 'test.key'), file], { encoding: 'utf8' }).trim()
    this.files.set(`catalog-${PLATFORM}.json`, await readFile(file))
    this.files.set(`catalog-${PLATFORM}.json.minisig2`, await readFile(`${file}.minisig2`))
  }

  private build(pkg: string, { files, damaged, version, revision = 1, ...more }: TestBuild): unknown {
    const data = archive(files)
    const name = `${pkg}-${version}-${revision}.tar.gz`
    this.files.set(name, data)
    return {
      version, revision, ...more,
      artifacts: [{
        role: 'main', url: `${this.url}/${name}`, size: data.length, format: 'tar.gz', strip: 1,
        unpacked_size: Object.values(files).reduce((n, f) => n + f.length, 0),
        sha256: damaged ? '0'.repeat(64) : createHash('sha256').update(data).digest('hex'),
      }],
    }
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    if (this.server.listening) await new Promise((r) => this.server.close(r))
  }
}

/** Small builds that cannot run, for tests of the install itself. */
export function testLines(php = '8.3.1'): TestLine[] {
  const server = (id: string, name: string, version: string): TestLine => ({
    package: id, name, kind: 'server', line: version.split('.').slice(0, 2).join('.'),
    builds: [{ version, files: { [`bin/${id}`]: name }, layout: { server: `bin/${id}`, stop: { method: 'signal' } } }],
  })
  return [
    {
      package: 'php', name: 'PHP', kind: 'runtime', line: '8.3', eol: '2027-12-31',
      builds: [{
        version: php,
        files: { 'bin/php': `php ${php}`, 'sbin/php-fpm': 'fpm', 'lib/ext/intl.so': 'intl' },
        layout: { bin: 'bin', php: 'bin/php', fpm: 'sbin/php-fpm', cgi: null, ext_dir: 'lib/ext' },
        extensions: [{ name: 'intl', type: 'php', file: 'lib/ext/intl.so', default: true }],
      }],
    },
    { package: 'php', name: 'PHP', kind: 'runtime', line: '7.4', eol: '2022-11-28', status: 'eol', builds: [{ version: '7.4.33', files: { 'bin/php': 'php' }, layout: { php: 'bin/php', ext_dir: 'ext' } }] },
    { package: 'php', name: 'PHP', kind: 'runtime', line: '7.0', status: 'unavailable', reason: 'Linux has no builds before 7.2.', builds: [] },
    server('nginx', 'nginx', '1.30.0'),
    server('caddy', 'Caddy', '2.11.9'),
  ]
}
