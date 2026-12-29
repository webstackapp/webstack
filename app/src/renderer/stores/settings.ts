import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import type { Settings, SettingsPatch } from '@shared/settings'
import { call, errorOf } from '../api'

export const useSettingsStore = defineStore('settings', () => {
  const settings = shallowRef<Settings | null>(null)

  async function load(): Promise<void> {
    settings.value = await call('settings:get')
  }

  /** Returns the error text, or null. */
  async function update(patch: SettingsPatch): Promise<string | null> {
    const error = await errorOf(call('settings:update', patch))
    if (error === null) await load()
    return error
  }

  return { settings, load, update }
})
