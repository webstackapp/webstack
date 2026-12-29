// Answers the `webstack` command (CLI-20, architecture.md 12). The companion has
// the socket, or the named pipe on Windows, and sends each request to the core.
import type { Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { CliProject } from '@shared/rpc/CliProject'
import type { CliReply } from '@shared/rpc/CliReply'
import type { CliRequestEvent } from '@shared/rpc/CliRequestEvent'
import { projectUrl } from '@shared/urls'
import type { ProjectRegistry } from './projects/registry'
import type { Companion, ProjectRunner, Routes } from './runtime/runner'

export interface CommandLineOptions {
  companion: Companion
  projects: Pick<ProjectRegistry, 'all'>
  runner: Pick<ProjectRunner, 'status' | 'start' | 'stop' | 'restart'>
  routes: Pick<Routes, 'ports'>
  /** Opens the project in the browser. */
  open: (id: string) => Promise<unknown>
}

export class CommandLine {
  constructor(private readonly o: CommandLineOptions) {
    o.companion.on('event', (method, params) => {
      if (method === 'cli.request') void this.reply(params as CliRequestEvent)
    })
  }

  /** The companion is ready. */
  listen(): Promise<unknown> {
    return this.o.companion.call('cli.listen')
  }

  private async reply({ id, method, params }: CliRequestEvent): Promise<void> {
    let reply: CliReply
    try {
      reply = { id, result: await this.answer(method, params) }
    } catch (e) {
      reply = { id, error: { code: -32000, message: (e as Error).message, data: { code: e instanceof AppError && e.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INTERNAL' } } }
    }
    // The command ends without an answer if the companion does.
    await this.o.companion.call('cli.reply', reply).catch(() => undefined)
  }

  private async answer(method: string, params: unknown): Promise<CliProject[] | CliProject | null> {
    const { projects, runner, open } = this.o
    if (method === 'project.list') return projects.all().map((p) => this.describe(p))
    const id = (params as { id?: unknown } | null)?.id
    const project = projects.all().find((p) => p.id === id)
    if (!project) throw new AppError('NOT_FOUND', 'The app does not have this project.')
    switch (method) {
      case 'project.status':
        break
      case 'project.start':
        await runner.start(project.id)
        break
      case 'project.stop':
        await runner.stop(project.id)
        break
      case 'project.restart':
        await runner.restart(project.id)
        break
      case 'project.open':
        await open(project.id)
        return null
      default:
        throw new AppError('INVALID', 'The app does not know this command. The command and the app can have different versions.')
    }
    return this.describe(project)
  }

  private describe(project: Project): CliProject {
    const { state, parts, problem, config_error } = this.o.runner.status(project.id)
    const { http, https } = this.o.routes.ports()
    return {
      id: project.id,
      name: project.name,
      url: projectUrl(project, project.hostnames[0]!, { http_port: http, https_port: https }),
      state,
      parts: parts.map(({ name, ok, detail }) => ({ name, state: ok ? 'running' : 'not running', detail })),
      problem: problem ?? config_error?.message ?? null,
    }
  }
}
