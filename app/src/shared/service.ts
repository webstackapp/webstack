// Services: databases, the Redis-compatible store and Mailpit (functional
// spec 10, architecture.md 3.3).
import { z } from 'zod'
import type { Project } from './project'

export const INSTANCE_SCHEMA = 1

export const SERVICES = ['mysql', 'mariadb', 'postgresql', 'redis', 'mailpit'] as const
export type ServiceId = (typeof SERVICES)[number]

export const SERVICE_NAMES: Record<ServiceId, string> = {
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  postgresql: 'PostgreSQL',
  redis: 'Redis-compatible',
  mailpit: 'Mailpit',
}

/** Services with databases, accounts and an administrator. */
export type DatabaseService = 'mysql' | 'mariadb' | 'postgresql'
export const isDatabase = (service: ServiceId): service is DatabaseService => service !== 'redis' && service !== 'mailpit'

/** The account that has all rights (SVC-22). */
export const ADMIN: Record<DatabaseService, string> = { mysql: 'root', mariadb: 'root', postgresql: 'postgres' }

/** The packages of the catalog that a service can come from. There is no Valkey for Windows. */
export const SERVICE_PACKAGES: Record<ServiceId, readonly string[]> = {
  mysql: ['mysql'],
  mariadb: ['mariadb'],
  postgresql: ['postgresql'],
  redis: ['valkey', 'redis'],
  mailpit: ['mailpit'],
}

export const servicePackage = (service: ServiceId, platform: string): string =>
  service === 'redis' && platform === 'win32' ? 'redis' : SERVICE_PACKAGES[service][0]!

/** The service of a package, or null if it is a different kind of package. */
export const serviceOf = (pkg: string): ServiceId | null => SERVICES.find((s) => SERVICE_PACKAGES[s].includes(pkg)) ?? null

/** The user can have several versions of them (SVC-2). */
export const hasLines = isDatabase

/** The port that programs expect (SVC-14). For Mailpit, this is the port for the mail. */
export const STANDARD_PORT: Record<ServiceId, number> = { mysql: 3306, mariadb: 3306, postgresql: 5432, redis: 6379, mailpit: 1025 }
/** The web page of Mailpit. */
export const MAILPIT_WEB_PORT = 8025

export const INSTANCE_ID = /^[a-z0-9](?:[a-z0-9.-]{0,98}[a-z0-9])?$/

/** A name that needs no special care in SQL, in a file name or in a URL. */
export const DATABASE_NAME = /^[a-z0-9_](?:[a-z0-9_-]{0,62})$/
export const databaseName = z.string().regex(DATABASE_NAME, 'use only a to z, 0 to 9, "_" and "-"')

const port = z.number().int().min(1).max(65535)
const account = z.object({
  databases: z.array(databaseName),
  user: z.string().regex(/^[a-z0-9_]{1,32}$/),
  password: z.string().regex(/^[A-Za-z0-9]{8,64}$/),
})
/** The databases of a project in one instance, with the account that has all rights on them (SVC-20, SVC-21). */
export type Account = z.infer<typeof account>

/** A service that a project uses. Only a database service has an account. */
export const attachmentSchema = z.object({ instance: z.string().regex(INSTANCE_ID), account: account.nullable().default(null) })
export type Attachment = z.infer<typeof attachmentSchema>

export const instanceSchema = z.object({
  schema: z.literal(INSTANCE_SCHEMA),
  id: z.string().regex(INSTANCE_ID),
  service: z.enum(SERVICES),
  /** Version line. */
  line: z.string().regex(/^\d+(\.\d+)?$/),
  /** The project that has the instance for itself. Null: it is shared (SVC-11). */
  project: z.string().nullable(),
  port,
  /** The web page of Mailpit. */
  web_port: port.nullable().default(null),
  /** It runs while the app runs (SVC-13). */
  pinned: z.boolean().default(false),
  admin_password: z.string().nullable(),
  /** Databases that no project uses (PRJ-52). */
  kept: z.array(account).default([]),
})
export type Instance = z.infer<typeof instanceSchema>

/** `MySQL 8.4`. A service with one version has no number. */
export const serviceTitle = (service: ServiceId, line: string): string => (hasLines(service) ? `${SERVICE_NAMES[service]} ${line}` : SERVICE_NAMES[service])
export const instanceTitle = ({ service, line }: Pick<Instance, 'service' | 'line'>): string => serviceTitle(service, line)

/** The name that the user types to delete an instance (SVC-17). */
export const instanceName = (i: Pick<Instance, 'service' | 'line' | 'project'>): string => (i.project ? `${instanceTitle(i)} (${i.project})` : instanceTitle(i))

export type InstanceState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'

export interface DatabaseView {
  name: string
  /** ID of the project, or null if no project uses it. */
  project: string | null
}

/** An instance as the UI sees it (SVC-16). */
export interface InstanceView extends Instance {
  state: InstanceState
  /** What is wrong, or what the instance does now. */
  detail: string | null
  /** The installed version, or null if the program is not installed. */
  version: string | null
  /** IDs of the projects that use it. */
  projects: string[]
  databases: DatabaseView[]
  /** It was only for a project that the user removed since then. */
  left: boolean
  /** Bytes of the data folder. Null before the first count. */
  size: number | null
  /** Unix socket. Null on Windows, and for a service without one. */
  socket: string | null
  /** The settings changed. They are active after a restart (SVC-15). */
  restart: boolean
}

export interface ServicesView {
  instances: InstanceView[]
  /** Files that the app cannot use. */
  problems: { file: string; reason: string }[]
}

export interface AttachInput {
  service: ServiceId
  line: string
  dedicated: boolean
  /** The ID of a service that a removed project left. It then belongs to this project, so `dedicated` is true. */
  left?: string
  /** The first database. The default is the name of the project. */
  database?: string
}

/** Where the databases of a project go (SVC-33). The service stays the same. */
export type MoveTarget = Pick<AttachInput, 'line' | 'dedicated'>

/** The account of the same databases in a different instance. A move leaves them there, and only they have the same password. */
export const copyIn = ({ kept }: Pick<Instance, 'kept'>, account: Account | null): Account | null =>
  kept.find((k) => k.password === account?.password) ?? null

/** What to delete when a project leaves an instance: some databases, or the complete instance if it belongs to the project (PRJ-52). */
export type Drop = string[] | 'instance'

/** The PHP versions that cannot use the new login method of MySQL, and on Windows of PostgreSQL. */
export const hasOldLogin = ({ php }: Pick<Project, 'php'>): boolean => {
  const [major = 0, minor = 0] = (php?.line ?? '').split('.').map(Number)
  return php !== null && (major < 7 || (major === 7 && minor < 4))
}

/** Why a project cannot log in to a version of a service, or null. */
export function loginProblem(project: Pick<Project, 'php'>, service: ServiceId, line: string): string | null {
  if (service !== 'mysql' || Number(line.split('.')[0]) < 9 || !hasOldLogin(project)) return null
  return `PHP ${project.php!.line} cannot log in to MySQL ${line}. Use MySQL 8.4, or PHP 7.4 or later.`
}

export interface Connection {
  service: ServiceId
  host: string
  port: number
  database: string | null
  user: string | null
  password: string | null
}

export function connection(instance: Pick<Instance, 'service' | 'port'>, account: Account | null): Connection {
  const { user = null, password = null, databases = [] } = account ?? {}
  return { service: instance.service, host: '127.0.0.1', port: instance.port, database: databases[0] ?? null, user, password }
}

/** A URL for frameworks and database clients. */
export function connectionUrl({ service, host, port: p, database, user, password }: Connection): string {
  if (service === 'redis') return `redis://${host}:${p}`
  if (service === 'mailpit') return `smtp://${host}:${p}`
  const scheme = service === 'postgresql' ? 'postgresql' : service
  const login = user === null ? '' : `${user}${password === null ? '' : `:${password}`}@`
  return `${scheme}://${login}${host}:${p}/${database ?? ''}`
}

/** `DATABASE_URL` for frameworks. They know MariaDB as `mysql`. */
export const databaseUrl = (c: Connection): string => connectionUrl(c.service === 'mariadb' ? { ...c, service: 'mysql' } : c)

/** Lines for the `.env` file of Laravel (SVC-23, SVC-41, SVC-50). */
export function envLines(c: Connection): string {
  const lines: [string, string | number][] =
    c.service === 'redis'
      ? [['REDIS_HOST', c.host], ['REDIS_PASSWORD', 'null'], ['REDIS_PORT', c.port]]
      : c.service === 'mailpit'
        ? [['MAIL_MAILER', 'smtp'], ['MAIL_HOST', c.host], ['MAIL_PORT', c.port], ['MAIL_USERNAME', 'null'], ['MAIL_PASSWORD', 'null']]
        : [
            ['DB_CONNECTION', c.service === 'postgresql' ? 'pgsql' : c.service], ['DB_HOST', c.host], ['DB_PORT', c.port],
            ['DB_DATABASE', c.database ?? ''], ['DB_USERNAME', c.user ?? ''], ['DB_PASSWORD', c.password ?? ''],
          ]
  return lines.map(([name, value]) => `${name}=${value}`).join('\n') + '\n'
}

/** Defines for `wp-config.php`. WordPress works only with MySQL and MariaDB. */
export function wordpressDefines(c: Connection): string | null {
  if (c.service !== 'mysql' && c.service !== 'mariadb') return null
  const values = { DB_NAME: c.database, DB_USER: c.user, DB_PASSWORD: c.password, DB_HOST: `${c.host}:${c.port}` }
  return Object.entries(values).map(([name, value]) => `define( '${name}', '${value ?? ''}' );`).join('\n') + '\n'
}
