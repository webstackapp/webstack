import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Download } from '@shared/runtimes'
import type { PartStatus, ProjectStatus } from '@shared/status'
import { Notices, type Note, type NoticeKind } from '../../src/main/desktop/notices'

const NAMES: Record<string, string> = { shop: 'Shop', blog: 'Blog' }
let notes: Note[]
let off: Set<NoticeKind>
let notices: Notices
beforeEach(() => {
  vi.useFakeTimers()
  notes = []
  off = new Set()
  notices = new Notices({ wanted: (kind) => !off.has(kind), show: (n) => notes.push(n), projectName: (id) => NAMES[id] ?? null })
})
afterEach(() => vi.useRealTimers())

const part = (ok: boolean): PartStatus => ({ id: 'x', name: 'Vite', ok, detail: ok ? null : 'Ended with code 1' })
const project = (id: string, state: ProjectStatus['state'], more: Partial<ProjectStatus> = {}): void =>
  notices.project({ id, state, parts: [part(state !== 'degraded')], commands: [], problem: null, config_error: null, applying: false, mail_blocked: false, ...more })
const titles = (): string[] => notes.map((n) => n.title)

describe('projects', () => {
  it('tells about a problem that stays', () => {
    project('shop', 'running')
    project('shop', 'degraded')
    vi.advanceTimersByTime(3000)
    expect(notes).toEqual([{ title: 'Shop has a problem', body: 'Vite: Ended with code 1', screen: '/projects/shop' }])
    // The same problem, with a different text.
    project('shop', 'degraded', { problem: 'Other' })
    vi.advanceTimersByTime(60_000)
    expect(notes).toHaveLength(1)
  })

  it('does not tell about a short problem, a start or a stop', () => {
    project('shop', 'degraded')
    vi.advanceTimersByTime(2000)
    project('shop', 'running')
    project('blog', 'starting', { parts: [part(false)] })
    project('blog', 'stopping', { parts: [part(false)] })
    project('blog', 'degraded', { applying: true })
    vi.advanceTimersByTime(60_000)
    expect(notes).toEqual([])
  })

  it('tells one time about a process that fails again and again, but about each start by the user', () => {
    for (let i = 0; i < 5; i++) {
      project('shop', 'degraded')
      vi.advanceTimersByTime(4000)
      project('shop', 'running')
      vi.advanceTimersByTime(4000)
    }
    expect(notes).toHaveLength(1)
    project('shop', 'starting')
    project('shop', 'stopped', { problem: 'PHP 8.3 is not installed.' })
    vi.advanceTimersByTime(3000)
    expect(notes[1]).toMatchObject({ body: 'PHP 8.3 is not installed.' })
  })

  it('tells about a new problem in the quiet time, if it stays', () => {
    project('shop', 'degraded')
    vi.advanceTimersByTime(4000)
    project('shop', 'running')
    vi.advanceTimersByTime(20_000)
    project('shop', 'degraded')
    vi.advanceTimersByTime(30_000)
    expect(notes).toHaveLength(1)
    // A different project does not wait for it.
    project('blog', 'degraded')
    vi.advanceTimersByTime(3000)
    expect(titles()).toEqual(['Shop has a problem', 'Blog has a problem'])
    project('shop', 'degraded', { problem: 'The last problem' })
    vi.advanceTimersByTime(10_000)
    expect(notes[2]).toMatchObject({ title: 'Shop has a problem', body: 'The last problem' })
    vi.advanceTimersByTime(120_000)
    expect(notes).toHaveLength(3)
  })

  it('makes one notification for several projects', () => {
    for (const id of ['shop', 'blog', 'removed']) project(id, 'stopped', { problem: 'The companion stopped, so the project stopped too.' })
    vi.advanceTimersByTime(3000)
    expect(notes).toEqual([{ title: '2 projects have a problem', body: 'Shop, Blog', screen: '/' }])
  })
})

it('tells when the router does not run', () => {
  const router = (state: 'starting' | 'running' | 'failed', detail: string | null = null): void => notices.router({ state, http: null, https: null, detail })
  router('failed', 'Port 80 is in use by nginx (process 12).')
  router('starting')
  vi.advanceTimersByTime(3000)
  expect(notes).toEqual([{ title: 'No project opens in the browser', body: 'Port 80 is in use by nginx (process 12).', screen: '/system' }])
  // It runs on other ports.
  router('running', 'Port 80 is in use.')
  vi.advanceTimersByTime(60_000)
  expect(notes).toHaveLength(1)
})

it('tells about a certificate that cannot be renewed', () => {
  notices.certs([{ id: 'shop', not_after: null, problem: 'No CA' }, { id: 'blog', not_after: null, problem: null }])
  vi.advanceTimersByTime(3000)
  notices.certs([{ id: 'shop', not_after: null, problem: 'No CA' }])
  vi.advanceTimersByTime(3000)
  expect(notes).toEqual([{ title: 'Shop: the certificate cannot be renewed', body: 'No CA', screen: '/system' }])
})

describe('downloads', () => {
  const d = (id: string, state: Download['state'], error: string | null = null): Download =>
    ({ id, package: id, line: '1', name: id, version: '1.0', state, phase: 'download', bytes: 0, total: 0, error })

  it('makes one notification at the end of all downloads', () => {
    notices.downloads([d('PHP', 'running'), d('nginx', 'waiting')])
    notices.downloads([d('PHP', 'done'), d('nginx', 'running')])
    expect(notes).toEqual([])
    notices.downloads([d('PHP', 'done'), d('nginx', 'done')])
    notices.downloads([d('PHP', 'done'), d('nginx', 'done')])
    expect(notes).toEqual([{ title: '2 downloads complete', body: 'PHP 1.0, nginx 1.0', screen: '/runtimes' }])
  })

  it('tells about a failure, also after a new try, and not about a cancelled download', () => {
    notices.downloads([d('PHP', 'running'), d('nginx', 'running')])
    notices.downloads([d('PHP', 'failed', 'No network'), d('nginx', 'done')])
    notices.downloads([d('PHP', 'running')])
    notices.downloads([d('PHP', 'failed', 'No network')])
    notices.downloads([d('PHP', 'running')])
    notices.downloads([])
    expect(notes.map((n) => [n.title, n.body])).toEqual([['Download failed', 'PHP 1.0: No network'], ['Download failed', 'PHP 1.0: No network']])
  })
})

it('respects the switch of each kind', () => {
  off = new Set(['project', 'port'])
  project('shop', 'degraded')
  notices.router({ state: 'failed', http: null, https: null, detail: null })
  notices.certs([{ id: 'shop', not_after: null, problem: 'No CA' }])
  vi.advanceTimersByTime(3000)
  expect(titles()).toEqual(['Shop: the certificate cannot be renewed'])
})
