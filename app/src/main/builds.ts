// The installed builds that a project can use (architecture.md 5.4).
import type { Project } from '@shared/project'
import type { Tool } from '@shared/tools'
import type { PhpBuild } from './config/php'

/** An installed web server build. Paths are absolute. */
export interface ServerBuild {
  /** The folder of the build. */
  path: string
  version: string
  exe: string
  /** Folder of the Apache modules. */
  modules?: string
}

/** An installed Node build. npm is in the folder of the program. */
export interface NodeBuild {
  path: string
  version: string
  exe: string
}

/** A command of a tool (catalog.md 6). */
export interface ToolCommand {
  name: string
  /** Absolute path. */
  file: string
  /** The program that runs the file. Null if the file is a program. */
  with: 'php' | 'node' | null
  /** Arguments before those of the user. */
  args: string[]
}

export interface ToolBuild {
  path: string
  line: string
  version: string
  commands: ToolCommand[]
}

/** An installed build of a service (functional spec 10). Paths are absolute. */
export interface ServiceBuild {
  path: string
  version: string
  server: string
  /** The command line client. */
  client: string | null
  /** The programs for a backup. */
  dump: string | null
  restore: string | null
  /** The program that makes a new data folder (PostgreSQL). */
  init: string | null
  /** The SQL files that make a new data folder (MariaDB). */
  initSql: string[]
  /** Messages and character sets. */
  share: string | null
  /** The arguments of `command` can have the words `{data}`, `{port}` and `{user}`. */
  stop: { method: 'signal' | 'terminate' } | { method: 'command'; command: string[] }
}

export interface Builds {
  /** The exact build, or the newest build of the line. Null if it is not installed. */
  php(line: string, build: string | null): PhpBuild | null
  /** The newest build of the line. */
  node(line: string): NodeBuild | null
  /** The newest build of the line that works with the project. */
  tool(id: Tool, project: Pick<Project, 'php' | 'node'>): ToolBuild | null
  nginx(): ServerBuild | null
  apache(): ServerBuild | null
  caddy(): ServerBuild | null
  /** The newest build of the package, or of one of its lines. */
  service(pkg: string, line: string | null): ServiceBuild | null
  /** The NSS `certutil` executable, for the trust stores of browsers. */
  certutil(): string | null
}

export const NO_BUILDS: Builds = {
  php: () => null, node: () => null, tool: () => null, nginx: () => null, apache: () => null, caddy: () => null, certutil: () => null,
  service: () => null,
}
