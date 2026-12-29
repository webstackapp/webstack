import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { trayView, type TrayActions, type TrayProject } from '../../src/main/desktop/tray-menu'

const actions = { start: vi.fn(), stop: vi.fn(), open: vi.fn(), startAll: vi.fn(), stopAll: vi.fn(), show: vi.fn(), quit: vi.fn() } satisfies TrayActions
const project = (id: string, state: TrayProject['state'], problem = state === 'degraded'): TrayProject => ({ id, name: id, state, problem })
const view = (projects: TrayProject[], failed = false) => trayView(projects, failed, actions)
const labels = (menu: MenuItemConstructorOptions[]) => menu.map((i) => (i.type === 'separator' ? '-' : `${i.label}${i.enabled === false ? ' (off)' : ''}`))
const submenu = (menu: MenuItemConstructorOptions[], label: string) => menu.find((i) => i.label === label)!.submenu as MenuItemConstructorOptions[]

describe('trayView (APP-10)', () => {
  it('has a submenu for each project, with the actions for its state', () => {
    const { menu, summary, state } = view([project('shop', 'running'), project('next', 'degraded'), project('old', 'stopped'), project('new', 'starting'), project('end', 'stopping')])
    expect(state).toBe('problem')
    expect(summary).toBe('Webstack: 3 running, 1 with a problem')
    expect(labels(menu)).toEqual([
      'Webstack: 3 running, 1 with a problem (off)', '-', '● shop', '⚠ next', '○ old', '● new', '● end', '-', 'Start all', 'Stop all', '-', 'Open Webstack', 'Quit Webstack',
    ])
    expect(labels(submenu(menu, '● shop'))).toEqual(['Stop', 'Open in browser'])
    expect(labels(submenu(menu, '⚠ next'))).toEqual(['Stop', 'Open in browser'])
    expect(labels(submenu(menu, '○ old'))).toEqual(['Start'])
    expect(labels(submenu(menu, '● new'))).toEqual(['Starting (off)', 'Stop'])
    expect(labels(submenu(menu, '● end'))).toEqual(['Stopping (off)'])
    submenu(menu, '○ old')[0]!.click!({} as never, undefined, {} as never)
    expect(actions.start).toHaveBeenCalledWith('old')
  })

  it('shows the overall state', () => {
    expect(view([])).toMatchObject({ state: 'idle', summary: 'Webstack: none running' })
    expect(labels(view([]).menu)).toEqual(['Webstack: none running (off)', '-', 'Start all (off)', 'Stop all (off)', '-', 'Open Webstack', 'Quit Webstack'])
    expect(view([project('a', 'running'), project('b', 'stopped')])).toMatchObject({ state: 'running', summary: 'Webstack: 1 running' })
    expect(view([project('a', 'degraded')])).toMatchObject({ state: 'problem', summary: 'Webstack: 1 with a problem' })
    // The router does not run, so no project opens.
    expect(view([project('a', 'running')], true).state).toBe('problem')
  })

  it('marks a project whose last start failed, but keeps the icon', () => {
    const { state, menu } = view([project('a', 'stopped', true)])
    expect(state).toBe('idle')
    expect(labels(submenu(menu, '⚠ a'))).toEqual(['Start'])
  })

  it('shows "&" in the name of a project', () => {
    expect(view([{ ...project('a', 'stopped'), name: 'Q&A' }]).menu[2]!.label).toBe('○ Q&&A')
  })
})
