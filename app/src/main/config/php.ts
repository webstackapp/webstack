// PHP config of one project: php.ini for the workers and the command line,
// and the FPM config (functional spec 6.2).
import { join } from 'node:path'
import { activeCustomExtensions, PHP_DEFAULTS, type Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { MailBlock } from '../runtime/blocked-mail'
import type { MailTarget } from '../services/services'
import { ini, slashes } from './quote'
import { GENERATED, POST_EXTRA_MB } from './types'

/** An installed PHP build. Paths are absolute. */
export interface PhpBuild {
  /** The folder of the build. */
  path: string
  /** Full version, for example `8.3.37`. */
  version: string
  php: string
  fpm: string | null
  cgi: string | null
  extDir: string
  extensions: PhpExtension[]
  /** CA bundle in the build, with the public roots only. */
  cafile?: string
  /** The file for `OPENSSL_CONF`: the default path of the build does not exist. */
  opensslConf?: string
}

export interface PhpExtension {
  name: string
  /** `builtin` is always on. `zend` loads with `zend_extension`. */
  type: 'builtin' | 'php' | 'zend'
  file?: string
  default?: boolean
}

export interface PhpInput {
  project: Project
  build: PhpBuild
  platform: NodeJS.Platform
  /** The folder with the custom extensions of the project. */
  customDir: string
  runDir: string
  logDir: string
  /** CA bundle with the local CA (TLS-21), if it exists. */
  cafile: string | null
  /** `mail()` sends to Mailpit (SVC-41), or fails. Null outside a project: PHP uses the mail program of the system. */
  mail: MailTarget | MailBlock | null
  /** Time zone of the system. */
  timezone: string
}

/** The extensions that load for this project, in load order. */
export function activeExtensions(project: Project, build: PhpBuild): PhpExtension[] {
  const wanted = project.php?.extensions ?? {}
  return build.extensions
    .filter((e) => e.type !== 'builtin' && (wanted[e.name] ?? e.default ?? false))
    // Xdebug must load after OPcache.
    .sort((a, b) => Number(a.name === 'xdebug') - Number(b.name === 'xdebug'))
}

export function phpIni(input: PhpInput, kind: 'web' | 'cli'): string {
  const { project, build, platform, customDir, runDir, logDir, cafile } = input
  if (!project.php) throw new AppError('INVALID', 'The project does not use PHP.')
  const path = (...p: string[]) => ini(slashes(join(...p), platform))
  const settings: Record<string, string> = {
    ...PHP_DEFAULTS,
    'date.timezone': input.timezone,
    ...project.php.settings,
  }
  const upload = project.web.max_upload_mb

  const lines = [
    `; ${GENERATED}`,
    '[PHP]',
    `extension_dir = ${path(build.extDir)}`,
    ...activeExtensions(project, build).map((e) => load(e.type, path(build.path, e.file ?? ''))),
    // They can need the extensions of the build.
    ...activeCustomExtensions(project).map((e) => load(e.type, path(customDir, e.id, e.file))),
    '',
    'expose_php = Off',
    'log_errors = On',
    `error_log = ${path(logDir, 'php-error.log')}`,
    `sys_temp_dir = ${path(runDir, 'tmp')}`,
    `upload_tmp_dir = ${path(runDir, 'tmp')}`,
    `session.save_path = ${path(runDir, 'sessions')}`,
    `upload_max_filesize = ${upload}M`,
    `post_max_size = ${upload + POST_EXTRA_MB}M`,
    'short_open_tag = Off',
    'variables_order = EGPCS',
    'zend.assertions = 1',
    'opcache.validate_timestamps = 1',
    'opcache.revalidate_freq = 0',
  ]
  if (cafile) lines.push(`openssl.cafile = ${path(cafile)}`, `curl.cainfo = ${path(cafile)}`)
  if (input.mail) lines.push(...mailLines(input.mail, platform, join(logDir, 'php-error.log')))
  lines.push('', '; Form settings')
  if (kind === 'cli') {
    // Exceptions for the command line (PHP-8).
    settings['max_execution_time'] = '0'
    settings['html_errors'] = 'Off'
    settings['opcache.enable_cli'] ??= 'Off'
  }
  for (const [name, value] of Object.entries(settings)) lines.push(`${name} = ${iniValue(value)}`)
  return lines.join('\n') + '\n'
}

const load = (type: PhpExtension['type'], file: string): string => `${type === 'zend' ? 'zend_extension' : 'extension'} = ${file}`

function mailLines(mail: MailTarget | MailBlock, platform: NodeJS.Platform, log: string): string[] {
  // A shell runs the command, so a path has quotes for it. A path on Windows cannot have a quote.
  const quote = (path: string): string => `"${platform === 'win32' ? path : path.replace(/[\\"$`]/g, '\\$&')}"`
  // The mailer of Symfony accepts a command with `-t` only.
  if ('mark' in mail) return [`sendmail_path = ${ini(`${quote(mail.exe)} block-mail ${quote(mail.mark)} ${quote(log)} -t`)}`]
  // On Windows, PHP sends the mail itself. PHP 7 needs an address for a mail without a sender.
  if (platform === 'win32') return ['SMTP = 127.0.0.1', `smtp_port = ${mail.port}`, 'sendmail_from = webstack@localhost']
  return [`sendmail_path = ${ini(`${quote(mail.exe)} sendmail --smtp-addr=127.0.0.1:${mail.port} -t`)}`]
}

/** Numbers, On/Off and constants such as `E_ALL & ~E_NOTICE` have no quotes. */
function iniValue(value: string): string {
  return /^(-?\d+[KMG]?|On|Off|[A-Z_0-9]+( *[&|^] *~?[A-Z_0-9]+)*)$/i.test(value) ? value : ini(value)
}

export function fpmConfig(input: Pick<PhpInput, 'project' | 'build'>, socket: string): string {
  const { project, build } = input
  if (!project.php) throw new AppError('INVALID', 'The project does not use PHP.')
  const [major = 0, minor = 0] = build.version.split('.').map(Number)
  const lines = [
    `; ${GENERATED}`,
    '[global]',
    'daemonize = no',
    // The companion writes it to the worker log.
    'error_log = /dev/stderr',
    '',
    `[${project.id}]`,
    `listen = ${ini(socket)}`,
    'listen.mode = 0600',
    'pm = ondemand',
    `pm.max_children = ${project.php.workers}`,
    'pm.process_idle_timeout = 60s',
    // The project's variables come from the environment of the FPM process.
    'clear_env = no',
    'catch_workers_output = yes',
  ]
  // Older versions stop on an unknown entry.
  if (major > 7 || (major === 7 && minor >= 3)) lines.push('decorate_workers_output = no')
  return lines.join('\n') + '\n'
}
