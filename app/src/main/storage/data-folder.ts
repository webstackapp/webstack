// The data folder and its layout (architecture.md 3).
import { join } from 'node:path'

/** The data folder, if the user selects no other one. Must equal `usual_folder` of the companion. */
export function usualDataFolder(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (platform === 'win32') return 'C:\\Webstack'
  if (platform === 'darwin') return join(home, 'Library/Application Support/Webstack')
  // The XDG specification says that a relative path is not valid.
  const xdg = env['XDG_DATA_HOME']
  return join(xdg?.startsWith('/') ? xdg : join(home, '.local/share'), 'webstack')
}

/** What the programs of a project use. */
export interface ProgramFolders {
  bin: string
  /** For the programs of the databases. */
  clients: string
  config: string
  user: string
  run: string
  logs: string
}

export class DataFolder {
  constructor(readonly path: string) {}

  get settings(): string {
    return join(this.path, 'settings.json')
  }
  get projects(): string {
    return join(this.path, 'projects')
  }
  get backups(): string {
    return join(this.path, 'backups')
  }
  get builds(): string {
    return join(this.path, 'builds')
  }
  /** What the downloads need until the unpack. */
  get downloads(): string {
    return join(this.path, 'downloads')
  }
  /** The folders of `instanceData`. */
  get serviceData(): string {
    return join(this.path, 'data')
  }
  /** The other folders of the app. */
  get others(): string[] {
    return [this.shims, this.run, this.backups, ...['catalog', 'ca', 'certs', 'config'].map((name) => join(this.path, name))]
  }
  project(id: string): string {
    return join(this.projects, `${id}.json`)
  }
  /** The folders for the default versions, which the shims start outside the projects (RT-8). */
  get defaults(): ProgramFolders {
    const config = join(this.path, 'config', 'default')
    return { bin: join(config, 'bin'), clients: join(config, 'clients'), config, user: join(config, 'user'), run: join(this.run, 'default'), logs: join(this.logs, 'default') }
  }
  programFolders(id: string): ProgramFolders {
    return { bin: this.projectBin(id), clients: join(this.projectConfig(id), 'clients'), config: this.projectConfig(id), user: this.projectUserConfig(id), run: this.projectRun(id), logs: this.projectLogs(id) }
  }
  /** Generated and user-owned config of a project. */
  projectConfig(id: string): string {
    return join(this.path, 'config', 'projects', id)
  }
  /** The commands of the tools of a project. */
  projectBin(id: string): string {
    return join(this.projectConfig(id), 'bin')
  }
  /** Copies of the compiled extensions that the user added, one folder for each (PHP-12). */
  projectExtensions(id: string): string {
    return join(this.projectConfig(id), 'extensions')
  }
  /** Config files that the user owns. The app never overwrites them. */
  projectUserConfig(id: string): string {
    return join(this.projectConfig(id), 'user')
  }
  /** The last valid content of the files that the user owns (EDT-5). */
  projectValidConfig(id: string): string {
    return join(this.projectConfig(id), 'valid')
  }
  /** What the shims read (architecture.md 3.4). */
  get shimIndex(): string {
    return join(this.path, 'shim-index.json')
  }
  get shims(): string {
    return join(this.path, 'shims')
  }
  /** The copy of the companion that stays when the app moves, for example with an AppImage. */
  get companion(): string {
    return join(this.shims, process.platform === 'win32' ? 'webstack.exe' : 'webstack')
  }
  /** The packages of `npm install -g`, for all Node lines. */
  get npm(): string {
    return join(this.path, 'npm')
  }
  get run(): string {
    return join(this.path, 'run')
  }
  /** The projects that ran before the last quit. */
  get lastRunning(): string {
    return join(this.run, 'last-running.json')
  }
  /** The size and the position of the main window. */
  get windowPlace(): string {
    return join(this.run, 'window.json')
  }
  /** Temporary files and PHP sessions of a project. */
  projectRun(id: string): string {
    return join(this.run, 'projects', id)
  }
  get instances(): string {
    return join(this.path, 'instances')
  }
  instance(id: string): string {
    return join(this.instances, `${id}.json`)
  }
  /** Generated and user-owned config of a service instance. */
  instanceConfig(id: string): string {
    return join(this.path, 'config', 'instances', id)
  }
  /** The data of a service instance. */
  instanceData(id: string): string {
    return join(this.serviceData, id)
  }
  /** Temporary files of a service instance. */
  instanceRun(id: string): string {
    return join(this.run, 'instances', id)
  }
  instanceLogs(id: string): string {
    return join(this.logs, 'instances', id)
  }
  get logs(): string {
    return join(this.path, 'logs')
  }
  projectLogs(id: string): string {
    return join(this.logs, 'projects', id)
  }
  projectCerts(id: string): string {
    return join(this.path, 'certs', id)
  }
}
