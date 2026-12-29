// What a project needs to run: folders, generated files and processes. This
// code only makes the description, so the tests can check each platform.
import { join } from 'node:path'
import { activeCustomExtensions, proxyCommand, type Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { ProcRun } from '@shared/rpc/ProcRun'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { ReloadSpec } from '@shared/rpc/ReloadSpec'
import type { Builds, ServerBuild } from '../builds'
import { APACHE_MAIN, apacheConfig } from '../config/apache'
import { nginxConfig, NGINX_MAIN } from '../config/nginx'
import { fpmConfig, phpIni, type PhpBuild, type PhpInput as PhpText } from '../config/php'
import type { ConfigFiles, PhpAddress, TlsPort } from '../config/types'
import type { LogLimits } from '../logs/limits'
import type { MailTarget } from '../services/services'
import type { MailBlock } from './blocked-mail'
import { MANUAL, manualConfig } from '../config/user-files'

/**
 * Time limit for a check of a config. The first start of a new program can
 * need more than a minute on Windows, while a virus scanner reads its files.
 */
export const CHECK_MS = 300_000

export interface PlanInput {
  project: Project
  platform: NodeJS.Platform
  builds: Builds
  /** Generated config of the project. */
  configDir: string
  userDir: string
  /** The files that the user owns, by absolute path. */
  user: UserFiles
  runDir: string
  logDir: string
  logs: LogLimits
  /** Where the PHP workers must listen. */
  php: PhpAddress | null
  /** Only for Apache, if the project has a certificate and uses HTTPS. */
  tls: TlsPort | null
  router: { http: number; https: number }
  /** The processes that listen only on `::1`, by command ID. */
  ipv6: ReadonlySet<string>
  cafile: string | null
  /** Mailpit, if the project uses it. */
  mail: MailTarget | MailBlock
  timezone: string
  /** Base environment of each process. */
  env: Record<string, string>
}

export interface UserFiles {
  /** Files of the current server type. */
  server: Record<string, string>
  /** `*.ini` files (PHP-5). */
  php: Record<string, string>
}

export interface Part {
  /** Name for the UI. */
  name: string
  spec: ProcStart
  /** Generated files that the process reads at start, by absolute path. */
  files: Record<string, string>
  /** Files of the user that the process reads at start, by absolute path. */
  user: Record<string, string>
}

export interface Plan {
  dirs: string[]
  /** Log files that the programs write themselves. */
  ownLogs: string[]
  /** PHP workers, in start order. */
  php: Part[]
  type: Project['server']['type']
  server: Part
  /** Checks the config of the server (WEB-36). */
  test: ProcRun
  /** Makes PHP read its config, and print the errors. */
  phpTest: ProcRun | null
  /** The generated main file of the server. In manual mode, the server does not use it. */
  generated: { file: string; text: string }
  /** The server config that the user owns, in manual mode. `text` is its first content. */
  manual: { file: string; text: string } | null
}

export const RESTART = { policy: 'on-failure' as const, max_retries: 5, backoff_ms: [500, 1000, 2000, 5000, 10_000] }
/** A server that ends after a signal of a different program has the exit code 0. */
const SERVER_RESTART = { ...RESTART, policy: 'always' as const }

/** Fails if a build is not installed (PRJ-31). */
export function planProject(input: PlanInput): Plan {
  const { project, builds, platform, runDir, logDir } = input
  let php: Part[] = []
  let phpTest: ProcRun | null = null
  if (project.mode === 'php' && project.php) {
    const build = builds.php(project.php.line, project.php.build)
    if (!build) throw missing(`PHP ${project.php.build ?? project.php.line}`)
    php = platform === 'win32' ? cgiPool(input, build) : [fpm(input, build)]
    phpTest = iniTest(input, build)
  }
  if (project.mode === 'proxy' && !proxyCommand(project)) {
    throw new AppError('INVALID', 'The project needs a process that serves HTTP.')
  }
  if (!builds.caddy()) throw missing('Caddy')
  const { type } = project.server
  const server = builds[type]()
  if (!server) throw missing(type === 'nginx' ? 'nginx' : 'Apache')
  const windows = platform === 'win32'
  return {
    dirs: [input.configDir, runDir, join(runDir, 'tmp'), join(runDir, 'sessions'), logDir],
    ownLogs: [
      ...(php.length ? [join(logDir, 'php-error.log')] : []),
      ...(windows ? [join(logDir, `${type}-access.log`), join(logDir, `${type}-error.log`)] : []),
    ],
    php,
    phpTest,
    type,
    ...(type === 'nginx' ? nginx(input, server) : apache(input, server)),
  }
}

function missing(what: string): AppError {
  return new AppError('BUILD_MISSING', `${what} is not installed.`)
}

const procId = (p: Project, name: string): string => `${procGroup(p.id)}/${name}`
export const procGroup = (id: string): string => `project:${id}`

type PhpInput = Pick<PlanInput, 'project' | 'platform' | 'configDir' | 'userDir' | 'runDir' | 'logDir' | 'cafile' | 'timezone' | 'env'> & Pick<PhpText, 'mail'>

interface PhpFiles {
  ini: string
  /** The file of the command line (PHP-8). */
  cliIni: string
  files: Record<string, string>
  /** The variables that make PHP read the config of the project. */
  vars: Record<string, string>
  /** All variables of a PHP worker. */
  env: Record<string, string>
  /** Folders for the start of `PATH`. Windows finds the DLL files there that a custom extension needs. */
  path: string[]
}

export function phpFiles(input: PhpInput, build: PhpBuild): PhpFiles {
  const { project, configDir, userDir, runDir, logDir, platform, cafile, mail, timezone } = input
  const [ini, cliIni] = [join(configDir, 'php.ini'), join(configDir, 'php-cli.ini')]
  const customDir = join(configDir, 'extensions')
  const text = { project, build, platform, customDir, runDir, logDir, cafile, mail, timezone }
  // PHP reads the user's `*.ini` files here, after php.ini (PHP-5).
  const scan = { PHP_INI_SCAN_DIR: join(userDir, 'php') }
  const openssl: Record<string, string> = build.opensslConf ? { OPENSSL_CONF: build.opensslConf } : {}
  return {
    ini,
    cliIni,
    path: platform === 'win32' ? activeCustomExtensions(project).map((e) => join(customDir, e.id)) : [],
    files: { [ini]: phpIni(text, 'web'), [cliIni]: phpIni(text, 'cli') },
    vars: { ...openssl, ...scan },
    env: { ...input.env, ...openssl, ...Object.fromEntries(project.env.map((e) => [e.name, e.value])), ...scan },
  }
}

/** The check of the config of the FPM pool is part of its start. */
function iniTest(input: PlanInput, build: PhpBuild): ProcRun {
  const files = phpFiles(input, build)
  return phpCheck(build, files.ini, '', input.runDir, serverEnv(files))
}

/** Runs PHP code. The errors of the start of PHP go to stderr. */
export function phpCheck(build: PhpBuild, ini: string, code: string, cwd: string, env: Record<string, string>): ProcRun {
  // PHP 7 does not show the errors of its start without `display_startup_errors`.
  const show = ['log_errors=0', 'display_errors=stderr', 'display_startup_errors=1', 'xdebug.mode=off'].flatMap((s) => ['-d', s])
  return { argv: [build.php, '-c', ini, ...show, '-r', code], cwd, env, env_clear: true, timeout_ms: CHECK_MS }
}

export const serverEnv = ({ env, path }: Pick<PhpFiles, 'env' | 'path'>): Record<string, string> =>
  path.length ? { ...env, PATH: [...path, env['PATH']].filter(Boolean).join(';') } : env

function fpm(input: PlanInput, build: PhpBuild): Part {
  const { project, configDir, runDir, logDir, php } = input
  if (!build.fpm || !php || !('socket' in php)) throw new Error('PHP-FPM needs a build with FPM and a socket')
  const { ini, files, env } = phpFiles(input, build)
  const conf = join(configDir, 'fpm.conf')
  const text = fpmConfig({ project, build }, php.socket)
  return {
    name: 'PHP',
    files: { ...files, [conf]: text },
    user: input.user.php,
    spec: {
      id: procId(project, 'php'),
      group: procGroup(project.id),
      argv: [build.fpm, '-F', '-y', conf, '-c', ini],
      cwd: runDir,
      env,
      env_clear: true,
      log: { file: join(logDir, 'php-fpm.log'), ...input.logs },
      stop: { method: 'signal', signal: 'TERM', timeout_ms: 15_000 },
      restart: SERVER_RESTART,
      ready: { unix: php.socket, timeout_ms: 10_000 },
    },
  }
}

/** Windows has no FPM, so the app runs a pool of `php-cgi` processes. */
function cgiPool(input: PlanInput, build: PhpBuild): Part[] {
  const { project, runDir, logDir, php } = input
  const cgi = build.cgi
  if (!cgi || !php || !('ports' in php)) throw new Error('the php-cgi pool needs a build with php-cgi and its ports')
  const own = phpFiles(input, build)
  const { ini, files } = own
  const env = serverEnv(own)
  return php.ports.map((port, i) => ({
    name: `PHP worker ${i + 1}`,
    files,
    user: input.user.php,
    spec: {
      id: procId(project, `php-${i + 1}`),
      group: procGroup(project.id),
      argv: [cgi, '-b', `127.0.0.1:${port}`, '-c', ini],
      cwd: runDir,
      // The worker exits after this number of requests, and the companion
      // starts a new one.
      env: { ...env, PHP_FCGI_MAX_REQUESTS: '1000' },
      env_clear: true,
      log: { file: join(logDir, `php-cgi-${i + 1}.log`), ...input.logs },
      stop: { method: 'terminate', timeout_ms: 5000 },
      restart: SERVER_RESTART,
      ready: { tcp: `127.0.0.1:${port}`, timeout_ms: 10_000 },
    },
  }))
}

function nginx(input: PlanInput, build: ServerBuild): ServerPlan {
  const { runDir, logDir } = input
  const windows = input.platform === 'win32'
  const base = [
    build.exe, '-e', windows ? join(logDir, 'nginx-error.log') : 'stderr', '-p', runDir, '-c', mainFile(input, NGINX_MAIN),
  ]
  const command = (signal: string) => ({ method: 'command' as const, argv: [...base, '-s', signal] })
  return webServer(input, {
    name: 'nginx',
    config: nginxConfig(input),
    main: NGINX_MAIN,
    argv: base,
    test: [...base, '-t'],
    stop: windows ? command('stop') : { method: 'signal', signal: 'TERM' },
    reload: windows ? command('reload') : { method: 'signal', signal: 'HUP' },
  })
}

function apache(input: PlanInput, build: ServerBuild): ServerPlan {
  const windows = input.platform === 'win32'
  const base = [build.exe, '-f', mainFile(input, APACHE_MAIN)]
  return webServer(input, {
    name: 'Apache',
    config: apacheConfig(input, build.modules ?? join(build.path, 'modules')),
    main: APACHE_MAIN,
    // On Windows, Apache stays in the foreground without an argument.
    argv: windows ? base : [...base, '-D', 'FOREGROUND'],
    test: [...base, '-t'],
    // Windows has no signals. Apache waits for named events.
    stop: windows ? { method: 'event', event: 'ap{pid}_shutdown' } : { method: 'signal', signal: 'TERM' },
    reload: windows ? { method: 'event', event: 'ap{pid}_restart' } : { method: 'signal', signal: 'USR1' },
  })
}

type ServerPlan = Pick<Plan, 'server' | 'test' | 'generated' | 'manual'>

/** The config file that the server starts with (WEB-32). */
function mainFile({ project: { server }, configDir, userDir }: PlanInput, generated: string): string {
  return server.manual ? join(userDir, server.type, MANUAL) : join(configDir, generated)
}

interface WebServer {
  name: string
  config: ConfigFiles
  /** Name of the generated main file. */
  main: string
  argv: string[]
  test: string[]
  stop: Omit<ProcStart['stop'], 'timeout_ms'>
  reload: ReloadSpec
}

function webServer(input: PlanInput, s: WebServer): ServerPlan {
  const { project, configDir, runDir, logDir, env } = input
  const { type, port, manual } = project.server
  const base = { cwd: runDir, env, env_clear: true }
  const log = (kind: string) => join(logDir, `${type}${kind}.log`)
  return {
    server: {
      name: s.name,
      files: Object.fromEntries(Object.entries(s.config).map(([name, text]) => [join(configDir, name), text])),
      user: input.user.server,
      spec: {
        ...base,
        id: procId(project, type),
        group: procGroup(project.id),
        argv: s.argv,
        // On Windows, the servers write their own access and error logs.
        log: { ...(input.platform === 'win32' ? { file: log('') } : { file: log('-access'), stderr_file: log('-error') }), ...input.logs },
        stop: { ...s.stop, timeout_ms: 15_000 },
        reload: s.reload,
        restart: SERVER_RESTART,
        ready: { tcp: `127.0.0.1:${port}`, timeout_ms: 10_000 },
      },
    },
    test: { ...base, argv: s.test, timeout_ms: CHECK_MS },
    generated: { file: join(configDir, s.main), text: s.config[s.main]! },
    manual: manual ? { file: mainFile(input, s.main), text: manualConfig(type, s.config[s.main]!) } : null,
  }
}
