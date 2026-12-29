// The config files that the config editor opens (EDT-1).
import type { Project } from './project'
import type { ServiceId } from './service'
import type { ConfigError } from './status'

export type ServerType = Project['server']['type']

/**
 * The path in the folder of the files that the user owns, or
 * `<server type>/generated` for the generated config of the server.
 */
export type ProjectFileId = `${ServerType}/${'server.conf' | 'top.conf' | 'manual.conf' | 'generated'}` | 'php/php.ini'

/** The settings of the user for a service (SVC-15). Mailpit has no config file. */
export const SERVICE_FILES = {
  mysql: 'mysql/user.cnf', mariadb: 'mariadb/user.cnf', postgresql: 'postgresql/user.conf', redis: 'redis/user.conf', mailpit: null,
} as const satisfies Record<ServiceId, string | null>
export type ServiceFileId = NonNullable<(typeof SERVICE_FILES)[ServiceId]>

/** The owner of a file is a project or a service instance. The ID of the file tells which one. */
export type ConfigFileId = ProjectFileId | ServiceFileId

const SERVER_FILES = ['server.conf', 'top.conf', 'manual.conf', 'generated'] as const

export const CONFIG_FILES: readonly ProjectFileId[] = [
  ...(['nginx', 'apache'] as const).flatMap((type) => SERVER_FILES.map((f) => `${type}/${f}` as const)),
  'php/php.ini',
]

/** Is it a config file of a project? */
export function isConfigFile(value: unknown): value is ProjectFileId {
  return (CONFIG_FILES as readonly unknown[]).includes(value)
}

export function isServiceFile(value: unknown): value is ServiceFileId {
  return value !== null && (Object.values(SERVICE_FILES) as unknown[]).includes(value)
}

export const isGenerated = (file: ConfigFileId): boolean => file.endsWith('/generated')

export interface ConfigFileView {
  /** Name of the project or the service. */
  owner: string
  /** Absolute path. */
  path: string
  text: string
  /** The content that a check found valid the last time, or null (EDT-5). */
  valid: string | null
  /** The project uses the manual file (WEB-32). */
  manual: boolean
}

export interface ConfigSaved {
  error: ConfigError | null
  /** Why there was no check, or why the change is not active. */
  problem: string | null
}

/** The main file of the generated config, by server type. */
export const MAIN_CONFIG: Record<ServerType, string> = { nginx: 'nginx.conf', apache: 'httpd.conf' }

/** The file of a project at a path that a program named in an error, or null if the editor does not open it. */
export function configFileAt(project: string, path: string | null): ProjectFileId | null {
  const parts = path?.split(/[\\/]/) ?? []
  const at = parts.lastIndexOf(project)
  if (at < 1 || parts[at - 1] !== 'projects') return null
  const [first, ...rest] = parts.slice(at + 1)
  if (first === 'user') {
    const id = rest.join('/')
    return isConfigFile(id) && !isGenerated(id) ? id : null
  }
  const type = (['nginx', 'apache'] as const).find((t) => MAIN_CONFIG[t] === first)
  return type && !rest.length ? `${type}/generated` : null
}
