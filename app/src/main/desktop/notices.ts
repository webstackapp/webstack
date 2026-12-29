// Decides when the user gets a notification of the system (LOG-5).
import type { Download } from '@shared/runtimes'
import { isActive } from '@shared/runtimes'
import type { Settings } from '@shared/settings'
import type { CertificateStatus, ProjectStatus, RouterStatus } from '@shared/status'
import { text } from './text'
import { Watch, type Trouble, type WatchTimes } from './watch'

export type NoticeKind = keyof Settings['notifications']

export interface Note {
  title: string
  body: string
  /** The route of the screen that a click opens. */
  screen: string
}

export interface NoticesOptions {
  /** The user turned this kind on, and does not see the window now. */
  wanted: (kind: NoticeKind) => boolean
  show: (note: Note) => void
  /** Null: the project does not exist. */
  projectName: (id: string) => string | null
  times?: WatchTimes
}

const t = text.notices

/** Why a project does not run as it must, or null. */
function troubleOf(s: ProjectStatus): string | null {
  if (s.config_error) return s.config_error.message
  if (s.problem) return s.problem
  const part = s.state === 'degraded' ? s.parts.find((p) => !p.ok) : undefined
  return part ? [part.name, part.detail].filter(Boolean).join(': ') : null
}

export class Notices {
  private readonly projects: Watch
  private readonly certificates: Watch
  private readonly ports: Watch
  /** Downloads that ended since the last notification. */
  private ended = new Map<string, Download>()
  /** Active when the core last changed the list. */
  private active = new Set<string>()

  constructor(private readonly o: NoticesOptions) {
    const watch = (tell: (list: Trouble[]) => void): Watch => new Watch(tell, o.times)
    this.projects = watch((list) => this.problems('project', list, t.project, (id) => `/projects/${id}`, '/'))
    this.certificates = watch((list) => this.problems('certificate', list, t.certificate, () => '/system', '/system'))
    this.ports = watch(([first]) => this.tell('port', { title: t.router, body: first!.text, screen: '/system' }))
  }

  project(status: ProjectStatus): void {
    // During a start or a stop, the parts are not ready yet.
    if (status.state === 'starting') this.projects.restart(status.id)
    else if (status.state !== 'stopping' && !status.applying) this.projects.set(status.id, troubleOf(status))
  }

  router({ state, detail }: RouterStatus): void {
    if (state !== 'starting') this.ports.set('router', state === 'failed' ? (detail ?? t.routerFailed) : null)
  }

  certs(list: readonly CertificateStatus[]): void {
    this.certificates.keep(list.map((c) => c.id))
    for (const { id, problem } of list) this.certificates.set(id, problem)
  }

  /** One notification for all downloads that run at the same time. */
  downloads(list: readonly Download[]): void {
    for (const d of list) if (this.active.has(d.id) && !isActive(d)) this.ended.set(d.id, d)
    this.active = new Set(list.filter(isActive).map((d) => d.id))
    if (this.active.size || !this.ended.size) return
    const ended = [...this.ended.values()]
    this.ended = new Map()
    const failed = ended.filter((d) => d.state === 'failed')
    const names = (l: Download[]): string => text.list(l.map((d) => `${d.name} ${d.version}`.trim()))
    const [first] = failed
    this.tell('download', first
      ? { title: t.downloadFailed(failed.length), body: failed.length === 1 ? `${names(failed)}: ${first.error ?? ''}` : names(failed), screen: '/runtimes' }
      : { title: t.downloadDone(ended.length), body: names(ended), screen: '/runtimes' })
  }

  /** A new version of the app. */
  release(version: string): void {
    this.tell('update', { title: t.update(version), body: t.updateBody, screen: '/settings/about' })
  }

  private problems(kind: NoticeKind, list: Trouble[], title: { one: (name: string) => string; more: (n: number) => string }, one: (id: string) => string, more: string): void {
    const found = list.flatMap(({ key, text }) => {
      const name = this.o.projectName(key)
      return name === null ? [] : [{ key, text, name }]
    })
    const [first] = found
    if (!first) return
    this.tell(kind, found.length === 1
      ? { title: title.one(first.name), body: first.text, screen: one(first.key) }
      : { title: title.more(found.length), body: text.list(found.map((f) => f.name)), screen: more })
  }

  private tell(kind: NoticeKind, note: Note): void {
    if (this.o.wanted(kind)) this.o.show(note)
  }
}
