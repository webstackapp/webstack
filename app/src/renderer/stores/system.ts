import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { AppInfo, CompanionInfo } from '@shared/ipc'
import { isEol, phpLines } from '@shared/php-lines'
import { newestNode } from '@shared/tools'
import { call } from '../api'
import { text } from '../text'
import { useRuntimesStore } from './runtimes'
import { useSettingsStore } from './settings'

export const useSystemStore = defineStore('system', () => {
  const runtimes = useRuntimesStore()
  const settings = useSettingsStore()
  const app = ref<AppInfo | null>(null)
  const companion = ref<CompanionInfo | null>(null)
  type Lines = readonly { line: string; eol: string | null }[]
  const options = (lines: Lines): { value: string; label: string }[] =>
    lines.map((l) => ({ value: l.line, label: l.eol !== null && isEol(l.eol) ? text.eol(l.line) : l.line }))
  const linesOf = (pkg: string): Lines | undefined => runtimes.view.packages.find((p) => p.id === pkg)?.lines.filter((l) => l.newest || l.installed)
  /** PHP lines for a menu, newest first. */
  const phpOptions = computed(() => options(linesOf('php') ?? phpLines(app.value?.platform ?? 'linux')))
  /** Node lines for a menu, newest first. Empty without a catalog. */
  const nodeOptions = computed(() => options(linesOf('node') ?? []))
  /** The lines of new projects: the ones of the settings, otherwise the newest ones. */
  const defaults = computed(() => ({
    php: settings.settings?.defaults.php_line ?? phpOptions.value[0]!.value,
    node: settings.settings?.defaults.node_line ?? newestNode(nodeOptions.value.map((o) => o.value)),
  }))

  /** The text for the helper, or for the permission on Windows. */
  const accessText = computed(() => {
    const { platform, appimage } = app.value ?? {}
    return text.system.access[platform === 'win32' ? 'permission' : platform === 'darwin' ? 'mac' : appimage ? 'appimage' : 'helper']
  })
  /** "Show in Finder", or the same for a different system. */
  const revealText = computed(() => text.common.reveal[app.value?.platform ?? 'linux'])

  async function load(): Promise<void> {
    app.value = await call('app:info')
  }

  /** Waits for the companion, so the first screen does not wait for it. */
  async function loadCompanion(): Promise<void> {
    companion.value = await call('companion:info')
  }

  return { app, companion, phpOptions, nodeOptions, defaults, accessText, revealText, load, loadCompanion }
})
