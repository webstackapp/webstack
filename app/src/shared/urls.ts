// The URLs of a project (WEB-3, WEB-6). No Node imports: the UI uses them too.
import type { Project } from './project'
import type { Settings } from './settings'

type Ports = Pick<Settings['network'], 'http_port' | 'https_port'>

export function projectUrl(project: Pick<Project, 'https'>, hostname: string, ports: Ports): string {
  const [scheme, port, standard] =
    project.https === 'off' ? ['http', ports.http_port, 80] : ['https', ports.https_port, 443]
  return `${scheme}://${hostname}${port === standard ? '' : `:${port}`}/`
}

export function projectUrls(project: Pick<Project, 'https' | 'hostnames'>, ports: Ports): string[] {
  return project.hostnames.map((h) => projectUrl(project, h, ports))
}
