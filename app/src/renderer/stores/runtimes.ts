import { defineStore } from 'pinia'
import { computed, shallowRef } from 'vue'
import { isActive, type Download, type InstallOptions, type RuntimesView } from '@shared/runtimes'
import { call, errorOf } from '../api'

/** Installed builds, the catalog and the downloads. The core sends each change. */
export const useRuntimesStore = defineStore('runtimes', () => {
  const view = shallowRef<RuntimesView>({
    catalog: { checking: false, fetched_at: null, expired: false, error: null },
    app: null,
    packages: [],
    sysdeps: [],
  })
  const downloads = shallowRef<Download[]>([])
  const active = computed(() => downloads.value.filter(isActive))
  const failed = computed(() => downloads.value.filter((d) => d.state === 'failed'))

  async function load(): Promise<void> {
    window.webstack.on('runtimes:change', (v) => (view.value = v))
    window.webstack.on('downloads:change', (d) => (downloads.value = d))
    ;[view.value, downloads.value] = await Promise.all([call('runtimes:list'), call('downloads:list')])
  }

  const errorOfSysdep = (id: string): string | null => failed.value.find((d) => d.package === id)?.error ?? null

  const check = (): Promise<null> => call('runtimes:check')
  const install = (pkg: string, line: string, options: InstallOptions): Promise<string | null> => errorOf(call('runtimes:install', pkg, line, options))
  const installSysdep = (id: string, options: InstallOptions): Promise<string | null> => errorOf(call('runtimes:install-sysdep', id, options))
  const uninstall = (pkg: string, line: string): Promise<string | null> => errorOf(call('runtimes:uninstall', pkg, line))
  const cancel = (id: string): Promise<null> => call('downloads:cancel', id)
  const retry = (id: string): Promise<string | null> => errorOf(call('downloads:retry', id))
  const clear = (): Promise<null> => call('downloads:clear')

  return { view, downloads, active, failed, errorOfSysdep, load, check, install, installSysdep, uninstall, cancel, retry, clear }
})
