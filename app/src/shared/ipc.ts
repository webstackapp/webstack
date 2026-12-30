// The typed contract between the renderer and the core (main process).
// The preload exposes exactly this API on `window.webstack` (NFR-6).
// Each channel name maps to its argument and result types.

import type { FoundApps } from './apps'
import type { ConfigFileId, ConfigFileView, ConfigSaved } from './config-file'
import type { DiagnosticsFile, SystemChecks } from './diagnostics'
import type { Detection, Difference, VersionChange } from './detect'
import type { CloneInput, GitAction, GitRun, GitView } from './git'
import type { LicencesView } from './licences'
import type { LogChunk, LogCursor } from './log'
import type { DuplicateInput, NewProject, PhpExtensionState, Project, ProjectPatch, ProjectProblem, ProjectProposal, ProjectView } from './project'
import type { Result } from './result'
import type { StoreStatus } from './rpc/StoreStatus'
import type { PathStatus } from './rpc/PathStatus'
import type { TrustStore } from './rpc/TrustStore'
import type { Download, InstallOptions, RuntimesView } from './runtimes'
import type { AttachInput, Drop, MoveTarget, ServicesView, ServiceId } from './service'
import type { Settings, SettingsPatch } from './settings'
import type { DiskUse, MovePlan, MoveView } from './storage'
import type { CertificateStatus, ConfigError, ProjectStatus, RouterStatus, SystemStatus, TrustView } from './status'

export interface AppInfo {
  name: string
  version: string
  platform: 'darwin' | 'win32' | 'linux'
  arch: string
  /** The app works there, but it is not tested. */
  windows_10: boolean
  /** Linux: the app runs from an AppImage. */
  appimage: boolean
  /** Absolute path. */
  data_folder: string
  /** The user can select a different data folder now (DATA-4). */
  data_folder_open: boolean
  versions: { electron: string; chrome: string; node: string }
}

export interface CompanionInfo {
  /** Absolute path of the companion executable. */
  path: string
  /** Companion version from `hello`, or null if it did not answer. */
  version: string | null
  error: string | null
}

/** Request/response channels: renderer calls, core answers. */
export interface IpcInvokeMap {
  'app:info': { args: []; result: AppInfo }
  /** The folder that Webstack uses if the user selects `path`: a new folder in it if it has other files. */
  'data-folder:check': { args: [path: string]; result: Result<{ path: string; existing: boolean }> }
  /** Uses the folder, and starts the app again. */
  'data-folder:use': { args: [path: string]; result: Result<null> }
  /** Shows the folder in the file manager. */
  'data-folder:reveal': { args: []; result: null }
  /** What a move to this folder does. */
  'data-folder:check-move': { args: [path: string]; result: Result<MovePlan> }
  /** Starts the app again, and moves the data then. */
  'data-folder:move': { args: [path: string]; result: Result<null> }
  /** Only the window of the move uses these. */
  'move:get': { args: []; result: MoveView }
  'move:retry': { args: []; result: null }
  /** Uses the old folder again. */
  'move:cancel': { args: []; result: null }
  /** Counts the sizes. It can need some seconds. */
  'disk:use': { args: []; result: DiskUse }
  'disk:clear-downloads': { args: []; result: Result<null> }
  'companion:info': { args: []; result: CompanionInfo }
  'settings:get': { args: []; result: Settings }
  'settings:update': { args: [patch: SettingsPatch]; result: Result<Settings> }
  /** The app starts when the user signs in. Null if this build cannot do it. */
  'login-item:get': { args: []; result: boolean | null }
  'login-item:set': { args: [on: boolean]; result: Result<null> }
  'projects:list': { args: []; result: { projects: ProjectView[]; problems: readonly ProjectProblem[] } }
  'projects:create': { args: [project: NewProject]; result: Result<Project> }
  /** A new project for a different folder, with the settings of a project (PRJ-46). */
  'projects:duplicate': { args: [id: string, input: DuplicateInput]; result: Result<Project> }
  'projects:update': { args: [id: string, patch: ProjectPatch]; result: Result<Project> }
  'projects:relocate': { args: [id: string, root: string]; result: Result<Project> }
  /** The extensions of the PHP build of the project. Null if the build is not installed. */
  'projects:extensions': { args: [id: string]; result: PhpExtensionState[] | null }
  /** Asks for a compiled extension, and adds it if PHP loads it (PHP-12). False if the user cancels. */
  'extensions:add': { args: [project: string]; result: Result<boolean> }
  /** PHP must load the file before it is on. */
  'extensions:switch': { args: [project: string, id: string, on: boolean]; result: Result<null> }
  /** Deletes the copy of the file too. */
  'extensions:remove': { args: [project: string, id: string]; result: Result<null> }
  /** The editors and the Git clients on this computer (APP-32). */
  'apps:list': { args: []; result: FoundApps }
  /** Opens the folder of a project in the external editor (PRJ-42) or in the Git client (GIT-8). */
  'projects:edit': { args: [id: string]; result: Result<null> }
  'projects:git-client': { args: [id: string]; result: Result<null> }
  /** Opens a shell with the programs of the project in the terminal of the user (CLI-1). */
  'projects:terminal': { args: [id: string]; result: Result<null> }
  /** Opens the file with the config error in the external editor, at its line (WEB-35). */
  'projects:edit-error': { args: [id: string]; result: Result<null> }
  /** Each later change comes with the event `git:change`. */
  'git:view': { args: []; result: GitView }
  /** Reads the state of one repository again. Answers at the end. */
  'git:refresh': { args: [project: string]; result: null }
  /** Starts a command. Its output and its end come with the event `git:change` (GIT-6). */
  'git:run': { args: [project: string, action: GitAction]; result: Result<null> }
  'git:cancel': { args: [project: string]; result: null }
  /** Starts the last command of the project in the terminal of the user. */
  'git:terminal': { args: [project: string]; result: Result<null> }
  /** Opens the page of the remote in the default browser (GIT-7). */
  'git:open-remote': { args: [project: string]; result: Result<null> }
  /** Makes a repository in the root of the project (PRJ-14). */
  'git:init': { args: [project: string]; result: Result<null> }
  /** Answers at the end of the clone, also if it failed. The output comes with the event `git:clone`. */
  'git:clone': { args: [input: CloneInput]; result: Result<GitRun> }
  'git:cancel-clone': { args: []; result: null }
  /** An error: the clone in the terminal is not complete. */
  'git:check-clone': { args: [root: string]; result: Result<null> }
  'git:clone-terminal': { args: [input: CloneInput]; result: Result<null> }
  /** `drop`: what to delete, by instance (PRJ-52). All other databases stay. */
  'projects:remove': { args: [id: string, drop?: Record<string, Drop>]; result: Result<null> }
  'projects:statuses': { args: []; result: ProjectStatus[] }
  'projects:start': { args: [id: string]; result: Result<null> }
  'projects:stop': { args: [id: string]; result: Result<null> }
  'projects:restart': { args: [id: string]; result: Result<null> }
  /** The user read that `mail()` sent nothing. */
  'projects:dismiss-mail': { args: [id: string]; result: null }
  /** Starts a process or a task of a project. The state is in the status of the project. */
  'commands:start': { args: [project: string, command: string]; result: Result<null> }
  /** Stops a process, or cancels a task. */
  /** Allows the install scripts that pnpm blocked, and runs the task again. */
  'commands:allow-builds': { args: [project: string, command: string]; result: Result<null> }
  'commands:stop': { args: [project: string, command: string]; result: Result<null> }
  'commands:restart': { args: [project: string, command: string]; result: Result<null> }
  /** "Validate and reload" (WEB-37). Returns what is wrong in the config, or null. */
  'projects:validate': { args: [id: string]; result: Result<ConfigError | null> }
  /** Takes over the server config, or returns to the generated config (WEB-32). */
  'projects:set-manual': { args: [id: string, manual: boolean]; result: Result<Project> }
  /** Opens a config file in its own editor window. `owner` is the ID of a project or of a service. */
  'config:edit': { args: [owner: string, file: ConfigFileId]; result: Result<null> }
  'config:read': { args: [owner: string, file: ConfigFileId]; result: Result<ConfigFileView> }
  /** Writes the file and checks the config. The error is `CHANGED` if the file does not have the content `base`. */
  'config:save': { args: [owner: string, file: ConfigFileId, text: string, base: string]; result: Result<ConfigSaved> }
  /** The manual file that Webstack would make now (EDT-6). */
  'config:compare': { args: [project: string]; result: Result<string> }
  /** Opens a config file in the external editor. */
  'config:open': { args: [owner: string, file: ConfigFileId]; result: Result<null> }
  'config:reveal': { args: [owner: string, file: ConfigFileId]; result: Result<null> }
  'projects:start-all': { args: []; result: null }
  'projects:stop-all': { args: []; result: null }
  'router:status': { args: []; result: RouterStatus }
  'router:restart': { args: []; result: null }
  'certs:status': { args: []; result: CertificateStatus[] }
  /** Makes a new certificate, also when the current one is good. */
  'certs:reissue': { args: [id: string]; result: Result<CertificateStatus> }
  /** The local CA and the stores of this system (TLS-3). */
  'trust:status': { args: []; result: Result<TrustView> }
  /** Can show a dialog of the system. The error is `CANCELLED` if the user says no. */
  'trust:install': { args: [store: TrustStore]; result: Result<StoreStatus> }
  'trust:remove': { args: [store: TrustStore]; result: Result<StoreStatus> }
  /** Asks for a file and writes the CA certificate to it, never the key (TLS-5). False if the user cancels. */
  'trust:export': { args: []; result: Result<boolean> }
  /** Log files of a project, or of the app and the router (`null`). */
  'logs:sources': { args: [project: string | null]; result: string[] }
  /** Lines after the cursor. With no cursor, the last lines of the file. */
  'logs:read': { args: [project: string | null, source: string, cursor: LogCursor | null]; result: LogChunk }
  /** Opens a log file in the external editor. */
  'logs:open': { args: [project: string | null, source: string]; result: Result<null> }
  'logs:reveal': { args: [project: string | null, source: string]; result: Result<null> }
  'licences:list': { args: []; result: LicencesView }
  /** Shows the licence texts of a build: its folder in the file manager, or the page of the vendor in the browser. */
  'licences:open': { args: [pkg: string, version: string, revision: number]; result: Result<null> }
  /** Shows the licences of the parts of Electron in a window. */
  'licences:electron': { args: []; result: Result<null> }
  'runtimes:list': { args: []; result: RuntimesView }
  /** Gets the current catalog. */
  'runtimes:check': { args: []; result: null }
  /** Installs or updates a line. The download continues after the answer. */
  'runtimes:install': { args: [pkg: string, line: string, options?: InstallOptions]; result: Result<null> }
  /** Installs all builds that a project needs and does not have. */
  /**
   * Downloads the missing builds of a new project, then runs its install tasks
   * one after the other (PRJ-15, PRJ-16). The user agreed to both.
   */
  'projects:prepare': { args: [id: string, tasks: string[]]; result: Result<null> }
  'runtimes:install-for': { args: [project: string, options?: InstallOptions]; result: Result<null> }
  /** Installs or updates a system dependency. Windows asks the user for admin rights. */
  'runtimes:install-sysdep': { args: [id: string, options?: InstallOptions]; result: Result<null> }
  'runtimes:uninstall': { args: [pkg: string, line: string]; result: Result<null> }
  /** Counts the sizes again. Each later change comes with the event `services:change`. */
  'services:list': { args: []; result: ServicesView }
  /** The name of the first database that `services:attach` makes. */
  'services:propose': { args: [project: string, input: AttachInput]; result: string }
  /** Uses a service in a project. Returns the ID of the instance. */
  'services:attach': { args: [project: string, input: AttachInput]; result: Result<string> }
  /** Makes a shared instance that no project uses yet. Returns its ID. */
  'services:add': { args: [service: ServiceId, line: string]; result: Result<string> }
  /** Databases that are not in `drop` stay in the instance (SVC-24). */
  'services:detach': { args: [project: string, id: string, drop: Drop]; result: Result<null> }
  /** Copies the databases of a project to a different instance, which the project uses after that. Downloads the build if necessary. Returns the instance. */
  'services:move': { args: [project: string, id: string, target: MoveTarget]; result: Result<string> }
  /** The project uses the copy of its databases in the instance `other`. */
  'services:use-copy': { args: [project: string, id: string, other: string]; result: Result<null> }
  'services:delete-copy': { args: [project: string, id: string, other: string]; result: Result<null> }
  'services:start': { args: [id: string]; result: Result<null> }
  'services:stop': { args: [id: string]; result: Result<null> }
  'services:restart': { args: [id: string]; result: Result<null> }
  'services:pin': { args: [id: string, pinned: boolean]; result: Result<null> }
  'services:set-port': { args: [id: string, port: number]; result: Result<null> }
  /** Deletes the instance with its data. `name` is what the user typed (SVC-17). */
  'services:delete': { args: [id: string, name: string]; result: Result<null> }
  'services:add-database': { args: [project: string, id: string, name: string]; result: Result<null> }
  'services:drop-database': { args: [id: string, name: string]; result: Result<null> }
  /** They ask for a file, and return its path. Null if the user cancels. */
  'services:import': { args: [id: string, name: string]; result: Result<string | null> }
  'services:export': { args: [id: string, name: string]; result: Result<string | null> }
  /** Opens a database in the database program of the user (SVC-31). */
  'services:open-client': { args: [id: string, name: string]; result: Result<null> }
  /** Shows the data folder in the file manager. */
  'services:reveal': { args: [id: string]; result: Result<null> }
  /** Opens the web page of Mailpit (SVC-42). */
  'services:inbox': { args: [id: string]; result: Result<null> }
  'downloads:list': { args: []; result: Download[] }
  'downloads:cancel': { args: [id: string]; result: null }
  'downloads:retry': { args: [id: string]; result: Result<null> }
  'downloads:clear': { args: []; result: null }
  /** The helper and the hosts file, read again from the system. */
  'system:status': { args: []; result: SystemStatus }
  /** Installs or updates the helper, or gives the right on Windows. Shows one admin dialog. */
  'system:install': { args: []; result: Result<null> }
  /** Removes the helper with all its changes, and the hosts block. */
  'system:uninstall': { args: []; result: Result<null> }
  /** Writes the hosts block again (DOM-14). */
  'system:repair': { args: []; result: SystemStatus }
  /** The commands of Webstack in new terminals (CLI-10). */
  'path:status': { args: []; result: Result<PathStatus> }
  /** Turns them on, or repairs them. */
  'path:install': { args: []; result: Result<null> }
  'path:remove': { args: []; result: Result<null> }
  /** Git, the applications of the user, and servers of an earlier run (LOG-6). */
  'system:checks': { args: []; result: SystemChecks }
  'system:stop-leftovers': { args: []; result: Result<null> }
  /** The complete content of the diagnostics file (LOG-7). It can need some seconds. */
  'diagnostics:prepare': { args: []; result: DiagnosticsFile[] }
  /** Asks for a file, and writes what the last `diagnostics:prepare` returned. Returns the path, or null if the user cancels. */
  'diagnostics:save': { args: []; result: Result<string | null> }
  /** Defaults for a new project: from a name (new folder) or from an existing folder. */
  'projects:propose': { args: [from: { name: string } | { root: string }]; result: ProjectProposal }
  /** Finds out what is in a folder, without a change (PRJ-22). */
  'projects:detect': { args: [root: string]; result: Result<Detection> }
  /** "Detect again": what is different in the folder of the project (PRJ-24). */
  'projects:differences': { args: [id: string]; result: Result<Difference[]> }
  /** The version files with a new value (CLI-19). Each later change comes with the event `versions:change`. */
  'versions:list': { args: []; result: VersionChange[] }
  /** The notice stays away until the file changes again. */
  'versions:ignore': { args: [project: string, field: VersionChange['field']]; result: null }
  /** The projects whose Vite has an address that Safari does not load. Each later change comes with the event `vite-http:change`. */
  'vite-http:list': { args: []; result: string[] }
  'vite-http:dismiss': { args: [project: string]; result: null }
  /** Opens a hostname of the project in the default browser. The default is the primary hostname. */
  'projects:open': { args: [id: string, hostname?: string]; result: Result<null> }
  /** Shows the project folder in the file manager. */
  'projects:reveal': { args: [id: string]; result: Result<null> }
  /** Asks for a folder. Returns null when the user cancels. */
  'dialog:folder': { args: [title: string, start?: string]; result: string | null }
}

/** Events: the core sends, the renderer listens. */
export interface IpcEventMap {
  /** The user selected a notification. The value is the route of its screen. */
  'app:open': string
  'projects:status': ProjectStatus
  /** Settings of a project changed, also by the app itself. For example, a process got a new port. */
  'projects:change': null
  /** The folder of the file in an editor window changed. */
  'config:change': null
  'router:status': RouterStatus
  'certs:status': CertificateStatus[]
  'runtimes:change': RuntimesView
  'downloads:change': Download[]
  'system:status': SystemStatus
  'services:change': ServicesView
  'versions:change': VersionChange[]
  'vite-http:change': string[]
  'git:change': GitView
  /** The clone that runs now. */
  'git:clone': GitRun
  'move:change': MoveView
}

export type IpcEvent = keyof IpcEventMap

export type IpcChannel = keyof IpcInvokeMap
/** They work before the app opens its data folder. */
export type MoveChannel = Extract<IpcChannel, `move:${string}`>

/** The API object that the preload puts on `window.webstack`. */
export type WebstackApi = {
  invoke<C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<IpcInvokeMap[C]['result']>
  /** Returns a function that stops the listener. */
  on<E extends IpcEvent>(event: E, listener: (value: IpcEventMap[E]) => void): () => void
}

export const IPC_EVENTS: readonly IpcEvent[] = [
  'app:open', 'projects:status', 'projects:change', 'config:change', 'router:status', 'system:status', 'runtimes:change', 'downloads:change', 'certs:status', 'services:change', 'git:change', 'git:clone',
  'versions:change', 'vite-http:change', 'move:change',
]

/** The type check fails if a channel is not in the list. */
const complete = <const T extends readonly IpcChannel[]>(list: T & ([Exclude<IpcChannel, T[number]>] extends [never] ? unknown : 'a channel is missing')): T => list

export const IPC_CHANNELS: readonly IpcChannel[] = complete([
  'app:info',
  'data-folder:check',
  'data-folder:use',
  'data-folder:reveal',
  'data-folder:check-move',
  'data-folder:move',
  'move:get',
  'move:retry',
  'move:cancel',
  'disk:use',
  'disk:clear-downloads',
  'companion:info',
  'settings:get',
  'settings:update',
  'login-item:get',
  'login-item:set',
  'projects:list',
  'projects:create',
  'projects:duplicate',
  'projects:update',
  'projects:relocate',
  'projects:extensions',
  'extensions:add',
  'extensions:switch',
  'extensions:remove',
  'apps:list',
  'projects:edit',
  'projects:git-client',
  'projects:terminal',
  'projects:edit-error',
  'git:view',
  'git:refresh',
  'git:run',
  'git:cancel',
  'git:terminal',
  'git:open-remote',
  'git:init',
  'git:clone',
  'git:cancel-clone',
  'git:check-clone',
  'git:clone-terminal',
  'projects:remove',
  'projects:statuses',
  'projects:start',
  'projects:stop',
  'projects:restart',
  'projects:dismiss-mail',
  'commands:start',
  'commands:allow-builds',
  'commands:stop',
  'commands:restart',
  'projects:validate',
  'projects:set-manual',
  'config:edit',
  'config:read',
  'config:save',
  'config:compare',
  'config:open',
  'config:reveal',
  'projects:start-all',
  'projects:stop-all',
  'router:status',
  'router:restart',
  'certs:status',
  'certs:reissue',
  'trust:status',
  'trust:install',
  'trust:remove',
  'trust:export',
  'logs:sources',
  'logs:read',
  'logs:open',
  'logs:reveal',
  'licences:list',
  'licences:open',
  'licences:electron',
  'runtimes:list',
  'runtimes:check',
  'runtimes:install',
  'projects:prepare',
  'runtimes:install-for',
  'runtimes:install-sysdep',
  'runtimes:uninstall',
  'services:list',
  'services:propose',
  'services:attach',
  'services:add',
  'services:detach',
  'services:move',
  'services:use-copy',
  'services:delete-copy',
  'services:start',
  'services:stop',
  'services:restart',
  'services:pin',
  'services:set-port',
  'services:delete',
  'services:add-database',
  'services:drop-database',
  'services:import',
  'services:export',
  'services:open-client',
  'services:reveal',
  'services:inbox',
  'downloads:list',
  'downloads:cancel',
  'downloads:retry',
  'downloads:clear',
  'system:status',
  'system:install',
  'system:uninstall',
  'system:repair',
  'path:status',
  'path:install',
  'path:remove',
  'system:checks',
  'system:stop-leftovers',
  'diagnostics:prepare',
  'diagnostics:save',
  'projects:propose',
  'projects:detect',
  'projects:differences',
  'versions:list',
  'versions:ignore',
  'vite-http:list',
  'vite-http:dismiss',
  'projects:open',
  'projects:reveal',
  'dialog:folder',
])

export function isIpcChannel(value: unknown): value is IpcChannel {
  return typeof value === 'string' && (IPC_CHANNELS as readonly string[]).includes(value)
}

export function isIpcEvent(value: unknown): value is IpcEvent {
  return typeof value === 'string' && (IPC_EVENTS as readonly string[]).includes(value)
}
