import { shell } from 'electron'
import { allHostnames, type Project } from '@shared/project'
import { AppError } from '@shared/result'
import { projectUrl } from '@shared/urls'
import type { Router } from '../runtime/router'

/** Opens a hostname of a project in the default browser. The default is the primary hostname. */
export async function openProject(project: Project, router: Pick<Router, 'ports'>, hostname = project.hostnames[0]!): Promise<void> {
  if (!allHostnames(project).includes(hostname)) throw new AppError('NOT_FOUND', `"${hostname}" is not a hostname of the project.`)
  // The router can use other ports than the settings (SYS-5).
  const { http, https } = router.ports()
  await shell.openExternal(projectUrl(project, hostname, { http_port: http, https_port: https }))
}
