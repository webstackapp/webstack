// The builds in `<data>/builds/` (architecture.md 5.4). There is no index
// file: a folder with a `build.json` is an installed build.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Project } from '@shared/project'
import { toolLine, type Tool } from '@shared/tools'
import type { Builds, NodeBuild, ServerBuild, ServiceBuild, ToolBuild } from '../builds'
import type { PhpBuild } from '../config/php'

export const isInside = (p: string): boolean => p !== '' && !/^([/\\]|[A-Za-z]:)/.test(p) && !p.split(/[/\\]/).includes('..')
/** A path inside the build folder. */
const inside = z.string().refine(isInside)

// The companion writes this file. Other fields of the layout are for later use.
const recordSchema = z.object({
  package: z.string(),
  name: z.string(),
  kind: z.string(),
  line: z.string(),
  version: z.string(),
  revision: z.number().int(),
  size: z.number(),
  layout: z
    .object({
      php: inside,
      fpm: inside.nullable(),
      cgi: inside.nullable(),
      ext_dir: inside,
      cafile: inside.nullable(),
      openssl_conf: inside,
      server: inside,
      modules: inside,
      certutil: inside,
      client: inside,
      dump: inside,
      restore: inside,
      init: inside,
      init_sql: z.array(inside),
      share: inside,
      stop: z.object({
        method: z.enum(['signal', 'command', 'event', 'terminate']),
        // The first entry is a path. The others are arguments.
        command: z.array(z.string()).optional(),
      }),
      node: inside,
      commands: z.array(
        z.object({
          // It becomes the name of a file.
          name: z.string().regex(/^[a-z][a-z0-9-]*$/),
          file: inside,
          with: z.enum(['php', 'node']).nullable().default(null),
          args: z.array(z.string().regex(/^[\w-]+$/)).default([]),
        }),
      ),
    })
    .partial()
    .nullable(),
  extensions: z.array(
    z.object({
      name: z.string(),
      type: z.enum(['builtin', 'php', 'zend']),
      file: inside.optional(),
      default: z.boolean().optional(),
    }),
  ),
  /** System dependencies (catalog.md 7). */
  requires: z.array(z.object({ id: z.string(), min_version: z.string().nullable() })).default([]),
  /** SPDX ids of all parts, and a folder in the build or a page of the vendor. */
  licences: z.array(z.string()).default([]),
  notices: z.string().nullable().default(null),
})

export interface InstalledBuild extends z.infer<typeof recordSchema> {
  /** Absolute path of the build folder. */
  path: string
}

type Version = { version: string; revision: number }

/** Above 0 if `a` is newer than `b`. */
export function compareBuilds(a: Version, b: Version): number {
  return compareVersions(a.version, b.version) || a.revision - b.revision
}

export function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true })
}

/** The form of `php.build` in a project file (RT-2). */
export const exactBuild = (b: Version): string => `${b.version}-${b.revision}`

export class InstalledBuilds implements Builds {
  private list: InstalledBuild[] = []

  constructor(private readonly folder: string) {}

  /** Reads the folder again. Call it after each install and removal. */
  async scan(): Promise<void> {
    const list: InstalledBuild[] = []
    for (const pkg of await subfolders(this.folder)) {
      for (const path of await subfolders(pkg)) {
        const build = await read(path)
        if (build) list.push(build)
      }
    }
    // Newest first, so the first match is the one to use.
    this.list = list.sort((a, b) => compareBuilds(b, a))
  }

  all(): readonly InstalledBuild[] {
    return this.list
  }

  /** The programs that the app starts as a server. */
  servers(): string[] {
    return this.list.flatMap(({ path, layout }) => [layout?.server, layout?.fpm, layout?.cgi].flatMap((p) => (p ? [join(path, p)] : [])))
  }

  /** The newest build of a package, or of one of its lines. */
  newest(pkg: string, line?: string): InstalledBuild | null {
    return this.list.find((b) => b.package === pkg && (line === undefined || b.line === line)) ?? null
  }

  php(line: string, build: string | null): PhpBuild | null {
    const b = build === null ? this.newest('php', line) : this.list.find((x) => x.package === 'php' && exactBuild(x) === build)
    if (!b?.layout?.php || !b.layout.ext_dir) return null
    const { php, fpm, cgi, ext_dir, cafile, openssl_conf } = b.layout
    const path = (p: string | null | undefined): string | null => (p ? join(b.path, p) : null)
    return {
      path: b.path,
      version: b.version,
      php: join(b.path, php),
      fpm: path(fpm),
      cgi: path(cgi),
      extDir: join(b.path, ext_dir),
      extensions: b.extensions,
      ...(cafile && { cafile: join(b.path, cafile) }),
      ...(openssl_conf && { opensslConf: join(b.path, openssl_conf) }),
    }
  }

  node(line: string): NodeBuild | null {
    const b = this.newest('node', line)
    return b?.layout?.node ? { path: b.path, version: b.version, exe: join(b.path, b.layout.node) } : null
  }

  tool(id: Tool, project: Pick<Project, 'php' | 'node'>): ToolBuild | null {
    const line = toolLine(project, id, this.lines(id))
    const b = line === null ? null : this.newest(id, line)
    if (!b?.layout?.commands) return null
    const commands = b.layout.commands.map((c) => ({ ...c, file: join(b.path, c.file) }))
    return { path: b.path, line: b.line, version: b.version, commands }
  }

  /** The installed lines of a package. */
  lines(pkg: string): string[] {
    return [...new Set(this.list.filter((b) => b.package === pkg).map((b) => b.line))]
  }

  nginx(): ServerBuild | null {
    return this.server('nginx')
  }

  apache(): ServerBuild | null {
    return this.server('apache')
  }

  caddy(): ServerBuild | null {
    return this.server('caddy')
  }

  service(pkg: string, line: string | null): ServiceBuild | null {
    const b = this.newest(pkg, line ?? undefined)
    if (!b?.layout?.server) return null
    const { server, client, dump, restore, init, init_sql = [], share, stop } = b.layout
    const path = (p: string | undefined): string | null => (p === undefined ? null : join(b.path, p))
    const [program, ...args] = stop?.command ?? []
    return {
      path: b.path,
      version: b.version,
      server: join(b.path, server),
      client: path(client),
      dump: path(dump),
      restore: path(restore),
      init: path(init),
      initSql: init_sql.map((p) => join(b.path, p)),
      share: path(share),
      stop: program ? { method: 'command', command: [join(b.path, inside.parse(program)), ...args] } : { method: stop?.method === 'signal' ? 'signal' : 'terminate' },
    }
  }

  certutil(): string | null {
    const b = this.newest('certutil')
    return b?.layout?.certutil ? join(b.path, b.layout.certutil) : null
  }

  private server(pkg: string): ServerBuild | null {
    const b = this.newest(pkg)
    if (!b?.layout?.server) return null
    const { server, modules } = b.layout
    return { path: b.path, version: b.version, exe: join(b.path, server), ...(modules ? { modules: join(b.path, modules) } : {}) }
  }
}

/** Names with a dot at the start are temporary folders of the companion. */
async function subfolders(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return []
    throw e
  })
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(dir, e.name))
}

async function read(path: string): Promise<InstalledBuild | null> {
  const file = join(path, 'build.json')
  try {
    return { ...recordSchema.parse(JSON.parse(await readFile(file, 'utf8'))), path }
  } catch (e) {
    // The companion deletes a folder with no build.json at the next start.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`${file} is not valid: ${(e as Error).message}`)
    return null
  }
}
