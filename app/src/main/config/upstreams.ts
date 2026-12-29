// The programs that a project server sends requests to: the process of proxy
// mode, and the targets of the proxy routes. The app can change the port of a
// process, so the addresses are in the files that the app controls (WEB-33).
import { proxyCommand, type Project } from '@shared/project'
import { unreachablePage } from './pages'
import type { ServerInput } from './types'

export interface Upstream {
  /** Its name in the config. */
  name: string
  port: number
  /** Null if the app does not know which one the program uses. */
  host: '127.0.0.1' | '[::1]' | null
}

export const APP = 'webstack_app'
export const routeName = (i: number): string => `webstack_route_${i}`

export function upstreams({ project, ipv6 }: Pick<ServerInput, 'project' | 'ipv6'>): Upstream[] {
  const command = (name: string, id: string): Upstream[] => {
    const port = project.commands.find((c) => c.id === id)?.serves_http?.port
    return port === undefined ? [] : [{ name, port, host: ipv6.has(id) ? '[::1]' : '127.0.0.1' }]
  }
  const app = proxyCommand(project)
  return [
    ...(app ? command(APP, app.id) : []),
    ...project.web.proxy_routes.flatMap((r, i) =>
      r.command === undefined ? [{ name: routeName(i), port: r.port!, host: null }] : command(routeName(i), r.command),
    ),
  ]
}

/** The page for a process that does not answer (WEB-9). It has only ASCII, because Apache sends it as ISO 8859-1. */
export function downPage(project: Project): string {
  const page = unreachablePage(project.name, proxyCommand(project)?.name ?? 'the process')
  return page.replace(/[^\0-\x7f]/gu, (c) => `&#${c.codePointAt(0)};`)
}
