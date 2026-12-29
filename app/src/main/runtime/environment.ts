// The environment of a project: which programs its commands start, and with
// which variables (PROC-4, PROC-12, PROC-14, PHP-8). Processes, tasks, the
// project terminal and the shims use the same one.
import { projectSchema, type Project } from '@shared/project'
import type { Settings } from '@shared/settings'
import { projectUrl } from '@shared/urls'
import type { Builds } from '../builds'
import type { ClientPrograms } from '../services/clients'
import type { MailTarget } from '../services/services'
import type { DataFolder, ProgramFolders } from '../storage/data-folder'
import type { MailBlock } from './blocked-mail'
import { systemEnv } from './env'
import { makeFolders, writeChanged } from './files'
import { phpFiles } from './plan'
import type { Trust } from './runner'
import { projectTools, writeClients, writeTools, type Program } from './tools'

export interface EnvironmentOptions {
  data: DataFolder
  builds: Builds
  platform: NodeJS.Platform
  trust: (project: Project) => Promise<Trust>
  mail: (project: Project) => MailTarget | MailBlock
  /** The programs for the databases of a project. Their files go in the folder `dir`. */
  clients: (project: Project, dir: string) => ClientPrograms
  routes: { ports(): { http: number; https: number } }
}

export interface ProjectEnvironment {
  /** Folders for the start of `PATH`. */
  path: string[]
  /** The variables of the app: they make PHP read the config of the project, and describe the project. */
  env: Record<string, string>
  /** The variables for this system, the local CA and the variables of the project. No name is also in `env`. */
  defaults: Record<string, string>
  /** What each command starts, by its name. */
  programs: ReadonlyMap<string, Program>
}

export class Environments {
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly o: EnvironmentOptions) {}

  /** Also writes the files that the programs need. */
  project(project: Project): Promise<ProjectEnvironment> {
    return this.queue(project.id, async () => {
      const { path, programs, php, base } = await this.prepare(project, this.o.data.programFolders(project.id), this.o.mail(project), true)
      const { http, https } = this.o.routes.ports()
      const [hostname] = project.hostnames
      const own = {
        WEBSTACK_PROJECT_ID: project.id,
        WEBSTACK_HOSTNAME: hostname!,
        WEBSTACK_URL: projectUrl(project, hostname!, { http_port: http, https_port: https }),
      }
      // The user can replace the variables of PHP, but not those of the project (PROC-12).
      const user = Object.fromEntries(project.env.map((v) => [v.name, v.value]))
      const env = { ...without(php, user), ...own }
      return { path, env, defaults: without({ ...base, ...user }, env), programs }
    })
  }

  /** The default versions, for a folder that is in no project (RT-8, CLI-13). */
  defaults({ php_line, node_line }: Pick<Settings['defaults'], 'php_line' | 'node_line'>): Promise<ProjectEnvironment> {
    return this.queue('', async () => {
      const { path, programs, php, base } = await this.prepare(noProject(php_line, node_line), this.o.data.defaults, null, false)
      return { path, env: php, defaults: base, programs }
    })
  }

  private async prepare(project: Project, folders: ProgramFolders, mail: MailTarget | MailBlock | null, services: boolean) {
    const { data, builds, platform } = this.o
    const clients = services ? this.o.clients(project, folders.clients) : undefined
    if (clients) await writeClients(folders.clients, clients.files)
    const tools = projectTools({ project, platform, builds, dir: folders.bin, npm: data.npm, clients, optional: mail === null })
    await writeTools(folders.bin, tools)
    const trust = await this.o.trust(project)
    const build = project.php && builds.php(project.php.line, project.php.build)
    let php: Record<string, string> = {}
    let extensions: string[] = []
    if (build) {
      const { config: configDir, user: userDir, run: runDir, logs: logDir } = folders
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
      const { cliIni, files, vars, path } = phpFiles({ project, platform, configDir, userDir, runDir, logDir, cafile: trust.cafile, mail, timezone, env: {} }, build)
      await makeFolders(runDir, logDir)
      await writeChanged({ [cliIni]: files[cliIni]! })
      // PHP finds `php-cli.ini` in this folder (PHP-8).
      php = { ...vars, PHPRC: configDir }
      extensions = path
    }
    return { path: [...tools.path, ...extensions], programs: tools.programs, php, base: { ...systemEnv(platform), ...trust.env } }
  }

  /** All commands of a project have the same files. */
  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work)
    this.queues.set(id, run.catch(() => undefined))
    return run
  }
}

const without = (vars: Record<string, string>, names: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(vars).filter(([name]) => !(name in names)))

/** Outside the projects, the programs use the settings of a new project. */
const noProject = (php: string | null, node: string | null): Project =>
  projectSchema.parse({
    schema: 1, id: 'default', name: 'Default', root: '/', mode: 'static', web: {}, hostnames: ['default.localhost'], https: 'off', hosts_mode: 'off',
    server: { type: 'nginx', port: 1 }, php: php && { line: php, workers: 1 }, node: node && { line: node },
  })
