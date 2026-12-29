// The parts of the core that keep state.
import { mkdir } from 'node:fs/promises'
import { ProjectRegistry } from './projects/registry'
import { InstanceStore } from './services/store'
import type { DataFolder } from './storage/data-folder'
import { SettingsStore } from './storage/settings'

export interface Core {
  data: DataFolder
  settings: SettingsStore
  projects: ProjectRegistry
  instances: InstanceStore
}

export async function openCore(data: DataFolder): Promise<Core> {
  await mkdir(data.path, { recursive: true, mode: 0o700 })
  const settings = await SettingsStore.open(data)
  return { data, settings, projects: await ProjectRegistry.open(data, settings), instances: await InstanceStore.open(data) }
}
