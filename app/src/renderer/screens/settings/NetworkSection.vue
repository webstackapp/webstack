<script setup lang="ts">
import { computed } from 'vue'
import { settingsSchema, SETTINGS_SCHEMA, type Settings } from '@shared/settings'
import CommitInput from '../../components/CommitInput.vue'
import SettingRow from '../../components/SettingRow.vue'
import { useFieldErrors } from '../../composables'
import { useRunsStore } from '../../stores/runs'
import { useSettingsStore } from '../../stores/settings'
import { text } from '../../text'

const store = useSettingsStore()
const runs = useRunsStore()
const { save } = useFieldErrors()
const t = text.settings

const network = computed(() => store.settings!.network)
const defaults: Settings['network'] = settingsSchema.parse({ schema: SETTINGS_SCHEMA }).network
const ports = [
  { key: 'http_port', label: t.httpPort, hint: t.routerPortHint },
  { key: 'https_port', label: t.httpsPort, hint: t.routerPortHint },
  { key: 'port_min', label: t.portMin, hint: t.portRangeHint },
  { key: 'port_max', label: t.portMax, hint: t.portRangeHint },
] as const
type Port = (typeof ports)[number]['key']

async function set(key: Port, value: number): Promise<void> {
  // The router uses its new ports only after a restart.
  if ((await save(key, store.update({ network: { [key]: value } }))) && (key === 'http_port' || key === 'https_port')) await runs.restartRouter()
}
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      v-for="p in ports"
      :key="p.key"
      :name="p.key"
      :label="p.label"
      :hint="p.hint"
      :changed="network[p.key] === defaults[p.key] ? undefined : String(defaults[p.key])"
      @reset="set(p.key, defaults[p.key])"
    >
      <CommitInput
        type="number"
        :value="network[p.key]"
        @commit="set(p.key, Number($event))"
      />
    </SettingRow>
  </div>
</template>
