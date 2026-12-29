// The state of projects (PRJ-30), of the front router and of the changes to
// the system, as the UI shows it.
import type { HelperStatus } from './rpc/HelperStatus'
import type { TrustStatusResult } from './rpc/TrustStatusResult'

export type ProjectState = 'stopped' | 'starting' | 'running' | 'degraded' | 'stopping'

export interface PartStatus {
  /** Process ID in the companion, for `proc.subscribe`. */
  id: string
  name: string
  ok: boolean
  /** What is wrong, or what the part does now. */
  detail: string | null
  /** It does not run, and the user can start it again. */
  ended?: boolean
}

/** What is wrong in a config file, in the words of the program that reads it (WEB-35). */
export interface ConfigError {
  message: string
  /** Absolute path, or null if the program does not name a file. */
  file: string | null
  line: number | null
}

/** A process or a task (PROC-6). */
export interface CommandStatus {
  /** ID of the command in the project. */
  id: string
  /**
   * - `restarting`: a process ended, and the app starts it again after a wait.
   *   After an error, the state stays until the process works again.
   * - `failed`: it ended with an error, or could not start.
   * - `stopped`: it did not run, ended without an error, or was stopped.
   */
  state: 'stopped' | 'starting' | 'running' | 'restarting' | 'stopping' | 'failed'
  /** Milliseconds since 1970: the start of the current or the last run. Null during the wait for a restart. */
  started: number | null
  /** The end of the last run. Null while it runs. */
  ended: number | null
  /** Of the last run. Null while it runs, or if the user stopped it. */
  exit_code: number | null
  detail: string | null
  /** The packages whose install scripts pnpm blocked, if the command failed because of them. */
  blocked?: string[]
}

export const isLive = ({ state }: CommandStatus): boolean => state !== 'stopped' && state !== 'failed'

export interface ProjectStatus {
  id: string
  state: ProjectState
  /** The servers, and the processes that must run now. */
  parts: PartStatus[]
  /** All commands of the project, in their order. */
  commands: CommandStatus[]
  /** Why the last start or the last change of the settings did not work. */
  problem: string | null
  /** The config is not valid. The last valid config runs, or the part does not run. */
  config_error: ConfigError | null
  /** The project runs, but PHP did not load an extension. */
  warning?: string | null
  /** The app applies changed settings now. */
  applying: boolean
  /** Windows only: the programs of the project need a long time to start. */
  slow?: boolean
  /** PHP wanted to send a mail, and the project has no Mailpit. */
  mail_blocked?: boolean
}

export interface RouterStatus {
  state: 'stopped' | 'starting' | 'running' | 'failed'
  /** Public ports, null before the first start. They can differ from the settings (SYS-5). */
  http: number | null
  https: number | null
  /** What is wrong, or null. */
  detail: string | null
}

/** The trust in the local CA. `node_ca` is the file that Node gets, or null if there is no CA yet. */
export type TrustView = TrustStatusResult & { node_ca: string | null }

/** The certificate of one project with HTTPS on. */
export interface CertificateStatus {
  /** Project ID. */
  id: string
  /** RFC 3339, null if there is no certificate yet. */
  not_after: string | null
  /** Why the last try did not work, or null. */
  problem: string | null
}

/** The block of the app in the hosts file (functional spec 8.2). */
export interface HostsStatus {
  /**
   * - `ok`: the file has all hostnames.
   * - `off`: the setting is off (DOM-16).
   * - `changed`: something else changed the block. Offer `system:repair` (DOM-14).
   * - `denied`: the app may not change the file. Offer `system:install` (SYS-5).
   * - `failed`: see `detail`.
   */
  state: 'ok' | 'off' | 'changed' | 'denied' | 'failed'
  /** Hostnames of projects that do not resolve because of this. */
  missing: string[]
  detail: string | null
}

export interface SystemStatus {
  /** Null while the companion does not answer. On Windows: the right to change the hosts file. */
  helper: HelperStatus | null
  hosts: HostsStatus
}
