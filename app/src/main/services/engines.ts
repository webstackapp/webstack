// How each service starts, stops and does its work (functional spec 10).
// This code only makes descriptions, so the tests can check each platform.
import { dirname, join, relative } from 'node:path'
import type { ProcRun } from '@shared/rpc/ProcRun'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { DirectStop } from '@shared/rpc/DirectStop'
import type { StopSpec } from '@shared/rpc/StopSpec'
import { SERVICE_FILES } from '@shared/config-file'
import { ADMIN, instanceTitle, isDatabase, type Account, type DatabaseService, type Instance } from '@shared/service'
import type { ServiceBuild } from '../builds'
import { slashes } from '../config/quote'
import { GENERATED } from '../config/types'
import type { LogLimits } from '../logs/limits'
import { RESTART } from '../runtime/plan'

/** A database gets this time for a clean stop (SVC-18). */
export const STOP_MS = 15_000
/** The first start of a new program can be slow on Windows, while a virus scanner reads its files. */
export const START_MS = 60_000
const INIT_MS = 600_000
const SQL_MS = 120_000
/** Import and export of a large database. */
const COPY_MS = 24 * 3600_000

/** The user's settings of the server (SVC-15). Mailpit has no config file. */
export const userFileName = (service: Instance['service']): string | null => SERVICE_FILES[service]?.split('/')[1] ?? null

const OWNED = 'Webstack creates this file and never changes it.'
const SQL_USER_TEXT = (name: string): string => `# ${OWNED}
# ${name} reads it after its own settings. Restart ${name} after a change.
[mysqld]
# max_connections = 200
`
/** The first content of the user's file. */
export const NEW_USER_FILE: Record<Instance['service'], string> = {
  mysql: SQL_USER_TEXT('MySQL'),
  mariadb: SQL_USER_TEXT('MariaDB'),
  postgresql: `# ${OWNED}\n# PostgreSQL reads it after its own settings. Restart PostgreSQL after a change.\n# max_connections = 200\n`,
  redis: `# ${OWNED}\n# The server reads it after its own settings. Restart the service after a change.\n# maxmemory 256mb\n`,
  mailpit: '',
}

export interface EngineInput {
  instance: Instance
  build: ServiceBuild
  platform: NodeJS.Platform
  configDir: string
  dataDir: string
  runDir: string
  logDir: string
  logs: LogLimits
  /** Unix socket. Null on Windows, and for a service without one. */
  socket: string | null
  env: Record<string, string>
}

export interface NewData {
  /** Files that `run` reads. */
  files: Record<string, string>
  run: ProcRun
  /** SQL files for stdin, before the text of `stdin`. */
  sql: string[]
}

export interface ServicePlan {
  /** Generated files, by absolute path. */
  files: Record<string, string>
  /** Makes the data of a new instance in the folder. Null: an empty folder is sufficient. */
  create: ((folder: string) => NewData) | null
  start: ProcStart
}

export const instanceProc = (id: string): string => `instance:${id}/server`

/** The socket of PostgreSQL has a name that depends on the port. */
export const POSTGRES_SOCKET = (port: number): string => `.s.PGSQL.${port}`

export function planService(input: EngineInput): ServicePlan {
  const { service } = input.instance
  if (service === 'postgresql') return postgresql(input)
  if (service === 'redis') return redis(input)
  if (service === 'mailpit') return mailpit(input)
  return mysql(input, service)
}

function start(input: EngineInput, argv: string[], more: Partial<ProcStart> = {}): ProcStart {
  const { instance, runDir, logDir, env } = input
  return {
    id: instanceProc(instance.id),
    group: `instance:${instance.id}`,
    argv,
    cwd: runDir,
    env,
    env_clear: true,
    log: { file: join(logDir, 'server.log'), ...input.logs },
    stop: stop(input),
    restart: RESTART,
    ready: {
      tcp: `127.0.0.1:${instance.web_port ?? instance.port}`,
      // They open the port before they read all of their settings.
      ...((instance.service === 'mysql' || instance.service === 'mariadb') && { greeting: true }),
      timeout_ms: START_MS,
    },
    ...more,
  }
}

function stop({ build, instance, platform, dataDir }: EngineInput): StopSpec {
  const { service, port } = instance
  if (build.stop.method !== 'command') {
    return { method: build.stop.method, timeout_ms: STOP_MS, ...(build.stop.method === 'signal' && { signal: 'TERM' }) }
  }
  const words: Record<string, string> = { data: dataDir, port: String(port), user: isDatabase(service) ? ADMIN[service] : '' }
  const argv = build.stop.command.map((a) => a.replace(/\{(data|port|user)\}/g, (_, name: string) => words[name]!))
  return {
    method: 'command',
    argv,
    timeout_ms: STOP_MS,
    ...(isDatabase(service) && { env: secret(service, instance.admin_password ?? '') }),
    ...(platform === 'win32' && { direct: directStop(instance, dataDir) }),
  }
}

/** The same request as the stop program of the server sends, but it also works while Windows shuts down. */
function directStop({ service, port }: Instance, dataDir: string): DirectStop | undefined {
  switch (service) {
    case 'mysql':
      // The pid of the first process, which only watches the server.
      return { kind: 'event', name: 'mysqld{pid}_shutdown' }
    case 'mariadb':
      return { kind: 'event', name: 'MySQLShutdown{pid}' }
    case 'postgresql':
      return { kind: 'postgres', pid_file: join(dataDir, 'postmaster.pid') }
    case 'redis':
      return { kind: 'tcp', address: `127.0.0.1:${port}`, text: 'SHUTDOWN SAVE\r\n' }
    case 'mailpit':
      return undefined
  }
}

const secret = (service: DatabaseService, password: string): Record<string, string> =>
  service === 'postgresql' ? { PGPASSWORD: password } : { MYSQL_PWD: password }

// --- MySQL and MariaDB ---

function mysql(input: EngineInput, service: 'mysql' | 'mariadb'): ServicePlan {
  const { instance, build, platform, configDir, dataDir, runDir, socket } = input
  const path = (p: string): string => `"${slashes(p, platform)}"`
  const [cnf, first] = [join(configDir, 'server.cnf'), join(configDir, 'init.sql')]
  const lines = [
    `# ${GENERATED}`,
    '[mysqld]',
    `basedir = ${path(build.path)}`,
    `datadir = ${path(dataDir)}`,
    ...(build.share ? [`lc-messages-dir = ${path(build.share)}`] : []),
    `tmpdir = ${path(join(runDir, 'tmp'))}`,
    `pid-file = ${path(join(runDir, 'server.pid'))}`,
    ...(socket ? [`socket = ${path(socket)}`] : []),
    `port = ${instance.port}`,
    'bind-address = 127.0.0.1',
    'character-set-server = utf8mb4',
    'max_allowed_packet = 256M',
    // The binary log is only for replicas and for backups of a live server.
    'skip-log-bin',
    ...(service === 'mysql' ? ['mysqlx = OFF'] : []),
    // Only for accounts of projects with an old PHP version.
    // PHP 7.0 stops if the server offers a login method that it does not know,
    // also if the account uses a different one. So the server offers the old one first.
    ...(service === 'mysql' && instance.line === '8.4' ? ['mysql-native-password = ON', 'authentication_policy = *:mysql_native_password,,'] : []),
    '',
    // The rest of the line is the path, so it has no quotes.
    `!include ${slashes(join(configDir, userFileName(service)!), platform)}`,
  ]
  const base = [build.server, `--defaults-file=${cnf}`]
  const files = {
    [cnf]: lines.join('\n') + '\n',
    // The server runs it before it accepts connections, so the account always has a password.
    [first]: `ALTER USER 'root'@'localhost' IDENTIFIED BY '${instance.admin_password ?? ''}';\n`,
  }
  const run = (argv: string[]): ProcRun => ({ argv, cwd: runDir, env: input.env, env_clear: true, timeout_ms: INIT_MS })
  return {
    files,
    create: (folder) =>
      service === 'mysql'
        ? { files: {}, sql: [], run: run([...base, `--datadir=${folder}`, '--initialize-insecure']) }
        : { ...mariadbData(input), run: run([...base, `--datadir=${folder}`, '--bootstrap']) },
    start: start(input, [
      ...base, `--init-file=${first}`,
      // Without it, the messages go to a file in the data folder.
      ...(platform === 'win32' ? ['--console'] : []),
    ]),
  }
}

/** The work of `mariadb-install-db`, which does not accept a path with a space. */
function mariadbData({ build }: EngineInput): Pick<NewData, 'files' | 'sql'> {
  return { files: {}, sql: build.initSql }
}
export const MARIADB_BEFORE = 'create database if not exists mysql;\nuse mysql;\nSET @auth_root_socket=NULL;\n'
/** The files make more than one `root` account, and the others have no password. */
export const MARIADB_AFTER = "\nDELETE FROM mysql.global_priv WHERE Host <> 'localhost';\n"

// --- PostgreSQL ---

const pgText = (text: string): string => `'${text.replaceAll("'", "''")}'`

function postgresql(input: EngineInput): ServicePlan {
  const { instance, build, platform, configDir, dataDir, runDir, socket } = input
  const path = (p: string): string => pgText(slashes(p, platform))
  const [conf, hba, password] = [join(configDir, 'server.conf'), join(configDir, 'pg_hba.conf'), join(runDir, 'password')]
  const lines = [
    `# ${GENERATED}`,
    `include ${path(join(dataDir, 'postgresql.conf'))}`,
    `hba_file = ${path(platform === 'win32' ? hba : join(dataDir, 'pg_hba.conf'))}`,
    `ident_file = ${path(join(dataDir, 'pg_ident.conf'))}`,
    "listen_addresses = '127.0.0.1'",
    `port = ${instance.port}`,
    `unix_socket_directories = ${socket ? path(dirname(socket)) : "''"}`,
    `include_if_exists ${path(join(configDir, userFileName('postgresql')!))}`,
  ]
  const env = { ...input.env, ...(platform !== 'win32' && { LC_ALL: 'C' }) }
  return {
    files: {
      [conf]: lines.join('\n') + '\n',
      // With `md5`, an account that has a SCRAM password still uses SCRAM.
      ...(platform === 'win32' && { [hba]: `# ${GENERATED}\nhost all all 127.0.0.1/32 md5\n` }),
    },
    create: (folder) => ({
      files: { [password]: `${instance.admin_password ?? ''}\n` },
      sql: [],
      run: {
        argv: [
          build.init ?? '', `--pgdata=${folder}`, '--encoding=UTF8', '--locale=C', '--locale-provider=icu', '--icu-locale=und',
          `--username=${ADMIN.postgresql}`, '--auth=scram-sha-256', `--pwfile=${password}`,
        ],
        cwd: runDir, env, env_clear: true, timeout_ms: INIT_MS,
      },
    }),
    start: start(input, [build.server, '-D', dataDir, `--config-file=${conf}`], {
      env,
      // The server refuses administrator rights. `initdb` drops them itself.
      ...(platform === 'win32' && { limited: true }),
    }),
  }
}

// --- Redis-compatible ---

function redis(input: EngineInput): ServicePlan {
  const { instance, build, configDir, dataDir, platform } = input
  // The build for Windows wants paths relative to its folder.
  const file = (name: string): string => slashes(relative(dataDir, join(configDir, name)), platform)
  const lines = [
    `# ${GENERATED}`, 'bind 127.0.0.1', `port ${instance.port}`, 'daemonize no', 'save 60 1', `include ${file(userFileName('redis')!)}`,
  ]
  return {
    files: { [join(configDir, 'server.conf')]: lines.join('\n') + '\n' },
    create: null,
    start: start(input, [build.server, file('server.conf')], { cwd: dataDir }),
  }
}

// --- Mailpit ---

function mailpit(input: EngineInput): ServicePlan {
  const { instance, build, dataDir } = input
  return {
    files: {},
    create: null,
    start: start(input, [
      build.server, `--smtp=127.0.0.1:${instance.port}`, `--listen=127.0.0.1:${instance.web_port}`,
      `--database=${join(dataDir, 'mail.db')}`, '--disable-version-check',
      // A framework can send any user name and password.
      '--smtp-auth-accept-any', '--smtp-auth-allow-insecure',
    ]),
  }
}

// --- Work with databases ---

export interface Login {
  user: string
  password: string
  /** Null: no database. */
  database: string | null
}

export const adminLogin = ({ service, admin_password }: Instance, database: string | null = null): Login => ({
  user: ADMIN[service as DatabaseService], password: admin_password ?? '', database,
})

const run = ({ instance, runDir, env }: EngineInput, login: Login, argv: string[], timeout_ms: number, stdin?: string): ProcRun => ({
  argv, cwd: runDir, env: { ...env, ...secret(instance.service as DatabaseService, login.password), PGCLIENTENCODING: 'UTF8' }, env_clear: true, timeout_ms,
  ...(stdin !== undefined && { stdin }),
})

function program(input: EngineInput, name: 'client' | 'dump' | 'restore'): string {
  const path = input.build[name]
  if (!path) throw new Error(`${instanceTitle(input.instance)} has no program "${name}"`)
  return path
}

const pgAddress = ({ instance }: EngineInput, { user, database }: Login): string[] => [
  '--host=127.0.0.1', `--port=${instance.port}`, `--username=${user}`, '--no-password', `--dbname=${database ?? ADMIN.postgresql}`,
]
const myAddress = ({ instance }: EngineInput, { user }: Login): string[] => ['--no-defaults', '--host=127.0.0.1', `--port=${instance.port}`, `--user=${user}`]

/** Runs the SQL text in a file. Prints one row per line, without names. */
export function sqlRun(input: EngineInput, login: Login, file: string, timeout = SQL_MS): ProcRun {
  const client = program(input, 'client')
  const argv =
    input.instance.service === 'postgresql'
      ? [client, '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1', ...pgAddress(input, login)]
      : [
          client, ...myAddress(input, login), '--default-character-set=utf8mb4', '--batch', '--skip-column-names', '--max-allowed-packet=1G',
          // A file cannot start other programs.
          input.instance.service === 'mysql' ? '--skip-system-command' : '--sandbox',
          ...(login.database === null ? [] : [login.database]),
        ]
  return run(input, login, argv, timeout, file)
}

export const importRun = (input: EngineInput, login: Login, file: string): ProcRun => sqlRun(input, login, file, COPY_MS)

/** Imports a backup in the own format of `pg_dump`. */
export const restoreRun = (input: EngineInput, login: Login, file: string): ProcRun =>
  run(input, login, [program(input, 'restore'), '--no-owner', '--no-privileges', '--exit-on-error', ...pgAddress(input, login), file], COPY_MS)

export function dumpRun(input: EngineInput, login: Login, file: string): ProcRun {
  const dump = program(input, 'dump')
  const argv =
    input.instance.service === 'postgresql'
      ? [dump, '--no-owner', '--no-privileges', `--file=${file}`, ...pgAddress(input, login)]
      : [
          dump, ...myAddress(input, login), '--default-character-set=utf8mb4', '--single-transaction', '--routines', '--events', '--no-tablespaces',
          // An account of a project cannot run the statement that this option leaves out.
          ...(input.instance.service === 'mysql' ? ['--set-gtid-purged=OFF'] : []),
          `--result-file=${file}`, login.database!,
        ]
  return run(input, login, argv, COPY_MS)
}

// All names have only letters, digits, `_` and `-`, and passwords only letters and digits.
const pgName = (name: string): string => `"${name}"`
const myName = (name: string): string => `\`${name}\``

/**
 * Makes the account and its databases, or corrects them. The account has all
 * rights on its databases, and none on the others (SVC-20, SVC-21).
 */
export function accountSql(service: DatabaseService, { user, password, databases }: Account, oldLogin: boolean): string {
  if (service === 'postgresql') {
    return [
      `SET password_encryption = '${oldLogin ? 'md5' : 'scram-sha-256'}';`,
      `SELECT 'CREATE ROLE ${pgName(user)}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${user}') \\gexec`,
      `ALTER ROLE ${pgName(user)} LOGIN PASSWORD '${password}';`,
      ...databases.flatMap((db) => [
        `SELECT 'CREATE DATABASE ${pgName(db)} OWNER ${pgName(user)}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}') \\gexec`,
        `ALTER DATABASE ${pgName(db)} OWNER TO ${pgName(user)};`,
        `REVOKE ALL ON DATABASE ${pgName(db)} FROM PUBLIC;`,
      ]),
    ].join('\n') + '\n'
  }
  const plugin = oldLogin ? 'mysql_native_password' : 'caching_sha2_password'
  const login = `'${user}'@'%' IDENTIFIED ${service === 'mysql' ? `WITH ${plugin} ` : ''}BY '${password}'`
  return [
    `CREATE USER IF NOT EXISTS ${login};`,
    `ALTER USER ${login};`,
    ...databases.flatMap((db) => [
      `CREATE DATABASE IF NOT EXISTS ${myName(db)};`,
      // In this statement, `_` stands for any character.
      `GRANT ALL PRIVILEGES ON ${myName(db.replaceAll('_', '\\_'))}.* TO '${user}'@'%';`,
    ]),
  ].join('\n') + '\n'
}

/** Deletes databases, and an account that has no database after that. */
export function dropSql(service: DatabaseService, databases: string[], user: string | null): string {
  const drop = (db: string): string => (service === 'postgresql' ? `DROP DATABASE IF EXISTS ${pgName(db)} WITH (FORCE);` : `DROP DATABASE IF EXISTS ${myName(db)};`)
  const account = user === null ? [] : [service === 'postgresql' ? `DROP ROLE IF EXISTS ${pgName(user)};` : `DROP USER IF EXISTS '${user}'@'%';`]
  return [...databases.map(drop), ...account].join('\n') + '\n'
}

const SYSTEM = ['mysql', 'sys', 'information_schema', 'performance_schema', 'postgres', 'template0', 'template1']
const ACCOUNTS = ['root', 'postgres', 'mysql', 'mariadb', 'public', 'user']
/** Names that the servers use themselves. */
export const isReserved = (name: string): boolean => SYSTEM.includes(name) || ACCOUNTS.includes(name) || name.startsWith('pg_')
export const isSystemDatabase = (name: string): boolean => SYSTEM.includes(name)

export const LIST_SQL: Record<DatabaseService, string> = {
  mysql: 'SHOW DATABASES;\n',
  mariadb: 'SHOW DATABASES;\n',
  postgresql: 'SELECT datname FROM pg_database WHERE NOT datistemplate;\n',
}
