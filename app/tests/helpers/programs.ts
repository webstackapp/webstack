// Real programs for tests. A test is skipped when they are not installed.
import { existsSync, readdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { Builds } from '../../src/main/builds'

const found = (path: string): string | null => (existsSync(path) ? path : null)
const windows = process.platform === 'win32'
const fpm = found('/usr/sbin') ? readdirSync('/usr/sbin').find((f) => f.startsWith('php-fpm')) : undefined

export const COMPANION = found(join(import.meta.dirname, '../../../target/debug', windows ? 'webstack.exe' : 'webstack'))
export const NGINX = found('/usr/sbin/nginx')
export const FPM = fpm ? `/usr/sbin/${fpm}` : null
export const CGI = found('/usr/bin/php-cgi')
export const APACHE = found('/usr/sbin/apache2')
export const APACHE_MODULES = '/usr/lib/apache2/modules'
export const CADDY = process.env['TEST_CADDY'] ?? found('/usr/local/bin/caddy')

/** The installed programs as builds. `dir` is a folder for small start scripts. */
export async function realBuilds(dir: string): Promise<Builds> {
  // As root, PHP-FPM and nginx do not start, or change the user, without these arguments.
  const program = async (name: string, exe: string | null, asRoot: string): Promise<string> => {
    if (!exe || process.getuid?.() !== 0) return exe ?? ''
    const path = join(dir, name)
    await writeFile(path, `#!/bin/sh\nexec ${exe} ${asRoot} "$@"\n`, { mode: 0o755 })
    return path
  }
  const php = {
    path: '/usr', version: `${fpm?.slice('php-fpm'.length)}.0`, php: '/usr/bin/php', cgi: null, extDir: '/usr/lib/php', extensions: [],
    fpm: await program('fpm', FPM, '-R'),
  }
  const nginx = { path: '/usr', version: '1', exe: await program('nginx', NGINX, `-g 'user root;'`) }
  return {
    php: () => (FPM ? php : null),
    nginx: () => (NGINX ? nginx : null),
    apache: () => (APACHE ? { path: '/usr', version: '2.4', exe: APACHE, modules: APACHE_MODULES } : null),
    caddy: () => (CADDY ? { path: '/usr', version: '2', exe: CADDY } : null),
    certutil: () => null,
    service: () => null,
    node: () => null,
    tool: () => null,
  }
}

// Outside the range that the system uses for port 0, and different for each
// Vitest worker, so tests that run at the same time do not take the same port.
let next = 21_000 + Number(process.env['VITEST_POOL_ID'] ?? 0) * 100

export async function freePort(): Promise<number> {
  for (;;) {
    const port = next++
    const server = createServer()
    const free = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true))
    })
    if (!free) continue
    await new Promise((resolve) => server.close(resolve))
    return port
  }
}
