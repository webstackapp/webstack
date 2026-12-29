// What the tray shows (APP-10).
import type { MenuItemConstructorOptions } from 'electron'
import type { ProjectState } from '@shared/status'
import { text } from './text'

/** The icon: nothing runs, projects run, or something needs attention. */
export type TrayState = 'idle' | 'running' | 'problem'

export interface TrayProject {
  id: string
  name: string
  state: ProjectState
  /** It does not run as it must, or its last start failed. */
  problem: boolean
}

export interface TrayActions {
  start(id: string): void
  stop(id: string): void
  open(id: string): void
  startAll(): void
  stopAll(): void
  show(): void
  quit(): void
}

export interface TrayView {
  state: TrayState
  summary: string
  menu: MenuItemConstructorOptions[]
}

const t = text.tray

/** In a menu label, "&" marks the letter for the keyboard. */
const label = (name: string): string => name.replaceAll('&', '&&')

/** `failed`: the front router does not run, so no project opens. */
export function trayView(projects: readonly TrayProject[], failed: boolean, on: TrayActions): TrayView {
  const up = projects.filter((p) => p.state !== 'stopped')
  const degraded = up.filter((p) => p.state === 'degraded').length
  const summary = t.summary(up.length - degraded, degraded)
  return {
    // A start that failed is not here: only a new start would remove it.
    state: failed || degraded ? 'problem' : up.length ? 'running' : 'idle',
    summary,
    menu: [
      { label: summary, enabled: false },
      { type: 'separator' },
      ...projects.map((p) => projectItem(p, on)),
      ...(projects.length ? [{ type: 'separator' as const }] : []),
      { label: t.startAll, enabled: up.length < projects.length, click: () => on.startAll() },
      { label: t.stopAll, enabled: up.length > 0, click: () => on.stopAll() },
      { type: 'separator' },
      { label: t.show, click: () => on.show() },
      { label: t.quit, click: () => on.quit() },
    ],
  }
}

function projectItem({ id, name, state, problem }: TrayProject, on: TrayActions): MenuItemConstructorOptions {
  const mark = problem ? t.marks.problem : state === 'stopped' ? t.marks.off : t.marks.ok
  const start: MenuItemConstructorOptions = { label: t.start, click: () => on.start(id) }
  const stop: MenuItemConstructorOptions = { label: t.stop, click: () => on.stop(id) }
  const open: MenuItemConstructorOptions = { label: t.open, click: () => on.open(id) }
  const submenu: Record<ProjectState, MenuItemConstructorOptions[]> = {
    stopped: [start],
    starting: [{ label: t.busy.starting, enabled: false }, stop],
    running: [stop, open],
    degraded: [stop, open],
    stopping: [{ label: t.busy.stopping, enabled: false }],
  }
  return { label: `${mark} ${label(name)}`, submenu: submenu[state] }
}
