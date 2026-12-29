// How the companion runs a process or a task of a project. This code only
// makes the description, so the tests can check each platform.
import { delimiter, join } from 'node:path'
import { allHostnames, proxyCommand, type Project, type ProjectCommand } from '@shared/project'
import type { ProcStart } from '@shared/rpc/ProcStart'
import type { LogLimits } from '../logs/limits'
import { commandProxy } from './env'
import type { ProjectEnvironment } from './environment'
import { procGroup, RESTART } from './plan'

export interface CommandInput {
  project: Project
  command: ProjectCommand
  /** The command line, with its placeholders. */
  line: string
  platform: NodeJS.Platform
  cwd: string
  logDir: string
  logs: LogLimits
  environment: Pick<ProjectEnvironment, 'path' | 'env' | 'defaults'>
  /** Variables of the system. */
  base: Record<string, string>
  /** The proxy variables of the system. */
  proxy: Record<string, string>
  /** URL of the hostname of the process. */
  devUrl: string | null
}

export const commandProc = (project: string, command: string): string => `${procGroup(project)}/command:${command}`
export const commandLog = (command: string): string => `command-${command}.log`

export function commandSpec(input: CommandInput): ProcStart {
  const { project, command, line, platform, cwd, logDir } = input
  const isProcess = command.kind === 'process'
  const http = command.serves_http
  return {
    id: commandProc(project.id, command.id),
    group: procGroup(project.id),
    argv: [],
    shell: http ? line.replaceAll('{port}', String(http.port)).replaceAll('{hostname}', ownHostname(input)) : line,
    // For example, `esbuild --watch` ends when stdin closes. A task that waits for input must not hang.
    open_stdin: isProcess,
    cwd,
    env: commandEnv(input),
    env_clear: true,
    log: { file: join(logDir, commandLog(command.id)), ...input.logs },
    stop: {
      ...(platform === 'win32' ? { method: 'terminate' as const } : { method: 'signal' as const, signal: 'TERM' }),
      timeout_ms: command.stop_timeout_s * 1000,
    },
    restart: { ...RESTART, ...(isProcess ? command.restart : { policy: 'never' }) },
    // Development servers can listen on IPv4 or only on IPv6.
    ...(http && { ready: { tcp: `localhost:${http.port}`, timeout_ms: http.timeout_s * 1000 } }),
  }
}

/** The browser uses this hostname for the process. */
function ownHostname({ project, command }: CommandInput): string {
  const own = command.id === proxyCommand(project)?.id ? null : command.serves_http?.hostname
  return own ?? project.hostnames[0]!
}

/** Later entries win. The user cannot replace the variables of the app (PROC-12). */
function commandEnv(input: CommandInput): Record<string, string> {
  const { project, command, platform, environment, base, proxy, devUrl } = input
  const http = command.serves_http
  const [hostname] = project.hostnames
  const own = ownHostname(input)
  const env: Record<string, string> = {
    // The output goes to a file, but the UI shows colours (PROC-6).
    FORCE_COLOR: '1',
    CLICOLOR_FORCE: '1',
    ...base,
    ...commandProxy(proxy, allHostnames(project), [...project.env, ...command.env].map((v) => v.name), platform),
    // Vite and Nuxt refuse requests for hostnames that they do not know. For Vite, the dot adds
    // the subdomains. Nuxt accepts the name that it listens on, which is this computer.
    ...(http && { __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.${own.endsWith(`.${hostname}`) ? hostname : own}`, NUXT_HOST: own }),
    ...environment.defaults,
    ...environment.env,
    ...Object.fromEntries(command.env.filter((v) => !v.name.startsWith('WEBSTACK_') || !(v.name in environment.env)).map((v) => [v.name, v.value])),
    ...(http && { PORT: String(http.port) }),
    ...(devUrl && { WEBSTACK_DEV_URL: devUrl }),
  }
  env['PATH'] = [...environment.path, env['PATH']].filter(Boolean).join(delimiter)
  return env
}
