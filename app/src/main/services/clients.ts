// The programs for the databases in a project terminal and in the shims
// (SVC-32). They connect to the services of the project if the user gives no
// other address.
import { join } from 'node:path'
import type { Project } from '@shared/project'
import { connection, instanceTitle, servicePackage, type Connection, type Instance, type ServiceId } from '@shared/service'
import type { Builds } from '../builds'
import { GENERATED } from '../config/types'

export interface ClientsInput {
  project: Pick<Project, 'services'>
  /** Null if the file of the instance is missing. */
  instance: (id: string) => Instance | null
  builds: Pick<Builds, 'service'>
  platform: NodeJS.Platform
  /** The folder for `files`. */
  dir: string
}

export interface ClientProgram {
  /** The command that the user types. */
  name: string
  /** The program and the arguments before those of the user. */
  argv: string[]
  env: Record<string, string>
  version: string
}

export interface ClientPrograms {
  programs: ClientProgram[]
  /** What is not installed, by the name of the command that needs it. */
  missing: Map<string, string>
  /** By absolute path. They have passwords, so only the user may read them. */
  files: Record<string, string>
}

type Kind = 'client' | 'dump' | 'restore'
/** The commands of each program. Those of MariaDB also have the names of MySQL. */
const NAMES: Record<Exclude<ServiceId, 'mailpit'>, Partial<Record<Kind, string[]>>> = {
  mysql: { client: ['mysql'], dump: ['mysqldump'] },
  mariadb: { client: ['mysql', 'mariadb'], dump: ['mysqldump', 'mariadb-dump'] },
  postgresql: { client: ['psql'], dump: ['pg_dump'], restore: ['pg_restore'] },
  redis: { client: ['redis-cli'] },
}

/** If two services have the same command, the first one of the project gets it. */
export function clientPrograms({ project, instance, builds, platform, dir }: ClientsInput): ClientPrograms {
  const programs = new Map<string, ClientProgram>()
  const missing = new Map<string, string>()
  const files: Record<string, string> = {}
  for (const attached of project.services) {
    const i = instance(attached.instance)
    if (!i || i.service === 'mailpit') continue
    const build = builds.service(servicePackage(i.service, platform), i.service === 'redis' ? null : i.line)
    const c = connection(i, attached.account)
    for (const [kind, names] of Object.entries(NAMES[i.service]) as [Kind, string[]][]) {
      for (const name of names) {
        if (programs.has(name) || missing.has(name)) continue
        const exe = build?.[kind]
        if (!build || !exe) {
          missing.set(name, instanceTitle(i))
          continue
        }
        const start = connect(c, exe, platform, join(dir, i.id))
        Object.assign(files, start.files)
        programs.set(name, { name, argv: start.argv, env: start.env, version: build.version })
      }
    }
  }
  return { programs: [...programs.values()], missing, files }
}

type Start = Pick<ClientProgram, 'argv' | 'env'> & Pick<ClientPrograms, 'files'>

function connect(c: Connection, exe: string, platform: NodeJS.Platform, dir: string): Start {
  switch (c.service) {
    case 'postgresql':
      return { argv: [exe], files: {}, env: withValues({ PGHOST: c.host, PGPORT: String(c.port), PGUSER: c.user, PGPASSWORD: c.password, PGDATABASE: c.database }) }
    case 'redis':
      return { argv: [exe, '-h', c.host, '-p', String(c.port)], env: {}, files: {} }
    default:
      return mysql(c, exe, platform, dir)
  }
}

/**
 * The password is in an option file, because MySQL shows a warning for a
 * password in a variable or an argument.
 */
function mysql(c: Connection, exe: string, platform: NodeJS.Platform, dir: string): Start {
  const cnf = join(dir, 'my.cnf')
  const lines = [
    `# ${GENERATED}`,
    '[client]', `host = ${c.host}`, `port = ${c.port}`, ...(c.user === null ? [] : [`user = ${c.user}`, `password = ${c.password ?? ''}`]),
    ...(c.database === null ? [] : ['[mysql]', `database = ${c.database}`]),
  ]
  const files = { [cnf]: lines.join('\n') + '\n' }
  // The programs look for `my.cnf` in this folder.
  if (platform === 'win32') return { argv: [exe], env: { MYSQL_HOME: dir }, files }
  // On other systems, `~/.my.cnf` would replace the values, so the file must be an argument.
  const start = join(dir, 'start.sh')
  return { argv: ['/bin/sh', start, exe], env: {}, files: { ...files, [start]: startScript(cnf) } }
}

/** MySQL accepts these options only in the first place. WP-CLI uses `--no-defaults`. */
const startScript = (cnf: string): string => `# ${GENERATED}
exe=$1
shift
case "$1" in
  --no-defaults | --defaults-*) exec "$exe" "$@" ;;
esac
exec "$exe" --defaults-file='${cnf.replaceAll("'", `'\\''`)}' "$@"
`

const withValues = (values: Record<string, string | null>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter((e): e is [string, string] => e[1] !== null))
