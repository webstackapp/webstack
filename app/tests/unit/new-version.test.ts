import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NewVersion } from '../../src/main/desktop/new-version'
import { DataFolder } from '../../src/main/storage/data-folder'
import { SettingsStore } from '../../src/main/storage/settings'

let dir: string
let settings: SettingsStore
const release = vi.fn()
const start = (): NewVersion => new NewVersion(settings, { release })
const app = (version: string): { version: string; page: string } => ({ version, page: 'https://example.test' })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ws-version-'))
  settings = await SettingsStore.open(new DataFolder(dir))
  release.mockClear()
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('tells about each version one time, also after a new start', async () => {
  const v = start()
  v.found(null)
  v.found(app('0.3.0'))
  v.found(app('0.3.0'))
  expect(release.mock.calls).toEqual([['0.3.0']])
  await vi.waitFor(() => expect(settings.get().general.update_told).toBe('0.3.0'))
  start().found(app('0.3.0'))
  expect(release).toHaveBeenCalledTimes(1)
  start().found(app('0.4.0'))
  expect(release).toHaveBeenLastCalledWith('0.4.0')
  await vi.waitFor(() => expect(settings.get().general.update_told).toBe('0.4.0'))
})

it('tells nothing if the user turned it off, or closed the notice', async () => {
  await settings.update({ general: { check_updates: false } })
  start().found(app('0.3.0'))
  await settings.update({ general: { check_updates: true, update_closed: '0.3.0' } })
  start().found(app('0.3.0'))
  expect(release).not.toHaveBeenCalled()
})
