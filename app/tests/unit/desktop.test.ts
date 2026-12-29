import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@shared/project'
import type { InstanceView } from '@shared/service'
import type { ProjectState, ProjectStatus } from '@shared/status'
import { LastRunning } from '../../src/main/desktop/last-running'
import { desktopFile, isTurnedOn, sessionAge } from '../../src/main/desktop/login-item'
import { whatRuns } from '../../src/main/desktop/quit-question'
import type { ProjectRunner } from '../../src/main/runtime/runner'
import { writeJson } from '../../src/main/storage/json-file'

vi.mock('electron', () => ({ app: {}, dialog: {} }))

describe('LastRunning (PRJ-36)', () => {
  let dir: string
  let file: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ws-last-'))
    file = join(dir, 'run', 'last-running.json')
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const follow = async () => {
    const runner = new EventEmitter()
    const last = await LastRunning.open(file)
    last.follow(runner as unknown as ProjectRunner)
    return { last, state: (id: string, state: ProjectState) => runner.emit('status', { id, state }), stop: (id: string) => runner.emit('stop', id) }
  }
  const saved = (ids: string[]) => vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(ids))

  it('forgets a project only when the user stops it', async () => {
    const { state, stop } = await follow()
    for (const id of ['a', 'b', 'c']) state(id, 'starting')
    state('a', 'running')
    state('b', 'degraded')
    state('c', 'stopped')
    await saved(['a', 'b'])
    // The companion ended, for example at the shutdown of the computer.
    state('a', 'stopped')
    stop('b')
    await saved(['a'])
    expect((await LastRunning.open(file)).list()).toEqual(['a'])
  })

  it('forgets the projects that do not start again with the app', async () => {
    // Not from a first `LastRunning`: its last write could come after the one below.
    await writeJson(file, ['a', 'b'])
    // The user starts only the marked project "a", which can also fail.
    const second = await follow()
    second.last.startsWith(['a', 'c'])
    await saved(['a'])
  })

  it('starts with an empty list if the file is missing or not valid', async () => {
    expect((await LastRunning.open(file)).list()).toEqual([])
    const bad = join(dir, 'bad.json')
    for (const text of ['', '{"a":1}', '[1]']) {
      await writeFile(bad, text)
      expect((await LastRunning.open(bad)).list()).toEqual([])
    }
  })
})

describe('whatRuns (APP-11)', () => {
  const projects = [
    { id: 'shop', name: 'Shop', commands: [{ id: 'vite', name: 'Vite' }] },
    { id: 'old', name: 'Old', commands: [{ id: 'build', name: 'Build' }] },
  ] as Project[]
  const status = (states: Record<string, ProjectState>, live: string[] = []) => (id: string) =>
    ({ state: states[id] ?? 'stopped', commands: live.map((c) => ({ id: c, state: 'running' })) }) as ProjectStatus
  const service = (more: Partial<InstanceView>) => ({ service: 'mysql', line: '8.4', project: null, state: 'running', pinned: false, projects: [], ...more }) as InstanceView

  it('gives the projects that are up', () => {
    expect(whatRuns(projects, status({ shop: 'degraded' }, ['vite']), [service({ projects: ['shop'] })])).toEqual(['Shop'])
    expect(whatRuns(projects, status({}), [])).toEqual([])
  })
  it('gives what runs without its project, but no pinned service', () => {
    expect(whatRuns(projects, status({}, ['build']), [service({}), service({ line: '9.1', pinned: true }), service({ line: '9.2', state: 'stopped' })])).toEqual(['Old: Build', 'MySQL 8.4'])
  })
})

it('quotes the path of the app in the start file of the desktop', () => {
  expect(desktopFile('/opt/Web stack/$a%b')).toContain('Exec="/opt/Web stack/\\\\$a%%b" --at-login\nTryExec=/opt/Web stack/$a%b\n')
  expect(desktopFile('/opt/Webstack.AppImage', '/tmp/.mount_x/webstack-app')).toContain('\nIcon=webstack-app\n')
})

it('sees that the system turned the start file off', () => {
  const file = desktopFile('/opt/webstack')
  expect(isTurnedOn(file)).toBe(true)
  expect(isTurnedOn(file.replace('enabled=true', 'enabled = false '))).toBe(false)
  expect(isTurnedOn(`${file}Hidden=true\n`)).toBe(false)
  expect(isTurnedOn(`${file}Hidden=false\n[Desktop Action new]\nHidden=true\n`)).toBe(true)
})

it('reads the age of the session on macOS', () => {
  const list = (age: string) => `  05:01 /sbin/launchd\n${age} /System/Library/CoreServices/Dock.app/Contents/MacOS/Dock\n   00:01 /Applications/Dock.app/Contents/MacOS/Dock\n`
  expect(['   00:09', '   12:30', '01:00:05', '02-01:00:00'].map((age) => sessionAge(list(age)))).toEqual([9, 750, 3605, 176_400])
  expect(sessionAge('00:09 /Applications/Other\n')).toBeNull()
})
