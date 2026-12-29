<script setup lang="ts">
// The path of a shim, for editors that ask for a program (CLI-32). It stays the
// same after an update of the program.
import { computed } from 'vue'
import { SHIM_GROUPS, type ShimGroup } from '@shared/tools'
import { useCopy } from '../composables'
import { useSettingsStore } from '../stores/settings'
import { useSystemStore } from '../stores/system'
import { text } from '../text'
import SettingRow from './SettingRow.vue'

const props = defineProps<{ command: 'php' | 'node' }>()
const settings = useSettingsStore()
const system = useSystemStore()
const { copied, copy } = useCopy()
const t = text.shimPath

const on = computed(() => (Object.keys(SHIM_GROUPS) as ShimGroup[]).some((g) => settings.settings!.shims[g] && (SHIM_GROUPS[g] as readonly string[]).includes(props.command)))
const path = computed(() => {
  const { platform, data_folder } = system.app!
  return platform === 'win32' ? `${data_folder}\\shims\\${props.command}.exe` : `${data_folder}/shims/${props.command}`
})
</script>

<template>
  <SettingRow
    :label="t.label(text.settings.shimGroups[command])"
    :hint="on ? t.hint : t.off"
    :code="on ? path : undefined"
  >
    <UButton
      color="neutral"
      variant="outline"
      :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
      :label="copied ? t.copied : t.copy"
      :disabled="!on"
      @click="copy('path', path)"
    />
  </SettingRow>
</template>
