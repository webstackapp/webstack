// What a first PHP project needs: a PHP line, the default web server and the
// router, and which of them must still be installed.
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { isActive, missingBuilds } from '@shared/runtimes'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'

interface FirstRuntimes {
  /** PHP lines that this system can have. Empty without a catalog. */
  lines: ComputedRef<{ value: string; label: string }[]>
  line: ComputedRef<string>
  chosen: Ref<string | null>
  /** What the item installs, for its title. */
  names: ComputedRef<string[]>
  /** Bytes to download. */
  size: ComputedRef<number>
  needs: ComputedRef<string[]>
  done: ComputedRef<boolean>
  busy: ComputedRef<boolean>
  /** `sysdeps`: also the software of the system that a build needs. */
  install: (sysdeps: boolean) => Promise<string | null>
}

export function useFirstRuntimes(): FirstRuntimes {
  const runtimes = useRuntimesStore()
  const settings = useSettingsStore()
  const system = useSystemStore()

  const lines = computed(() => {
    const php = runtimes.view.packages.find((p) => p.id === 'php')
    const here = new Set(php?.lines.filter((l) => l.installed ?? l.newest).map((l) => l.line))
    return system.phpOptions.filter((o) => here.has(o.value))
  })
  const chosen = ref<string | null>(null)
  const line = computed(() => chosen.value ?? settings.settings!.defaults.php_line ?? lines.value[0]?.value ?? '')

  const server = computed(() => settings.settings!.defaults.server)
  const missing = computed(() => (lines.value.length ? missingBuilds(runtimes.view.packages, { php: { line: line.value }, node: null, server: server.value }) : []))

  return {
    lines,
    line,
    chosen,
    names: computed(() => (lines.value.length ? [text.phpLine(line.value), text.server[server.value]] : [])),
    size: computed(() => missing.value.reduce((sum, m) => sum + m.size, 0)),
    needs: computed(() => [...new Set(missing.value.flatMap((m) => m.needs))]),
    done: computed(() => lines.value.length > 0 && !missing.value.length),
    busy: computed(() => missing.value.some((m) => runtimes.downloads.some((d) => d.package === m.package && d.line === m.line && isActive(d)))),
    async install(sysdeps) {
      // New projects use the line that the user selects here.
      let error = chosen.value === null ? null : await settings.update({ defaults: { php_line: chosen.value } })
      for (const m of missing.value) error ??= await runtimes.install(m.package, m.line, { allow_expired: runtimes.view.catalog.expired, sysdeps })
      return error
    },
  }
}
