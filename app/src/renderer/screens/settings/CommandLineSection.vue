<script setup lang="ts">
// Which commands have a shim (CLI-11). The System screen has the switch for all of them.
import { computed } from 'vue'
import { SHIM_GROUPS, type ShimGroup } from '@shared/tools'
import SettingRow from '../../components/SettingRow.vue'
import { useFieldErrors } from '../../composables'
import { useIntegrationStore } from '../../stores/integration'
import { useSettingsStore } from '../../stores/settings'
import { text } from '../../text'

const store = useSettingsStore()
const integration = useIntegrationStore()
const { save } = useFieldErrors()
const t = text.settings

const groups = Object.keys(SHIM_GROUPS) as ShimGroup[]
const off = computed(() => integration.path?.state === 'off')
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      :label="t.terminals"
      :hint="off ? text.system.path.off : t.terminalsOn"
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="text.system.open"
        :to="{ name: 'system' }"
      />
    </SettingRow>
    <SettingRow
      v-for="g in groups"
      :key="g"
      :name="g"
      :label="t.shimGroups[g]"
      :hint="SHIM_GROUPS[g].join(', ')"
    >
      <USwitch
        :model-value="store.settings!.shims[g]"
        :aria-label="t.shimGroups[g]"
        @update:model-value="save(g, store.update({ shims: { [g]: $event } }))"
      />
    </SettingRow>
  </div>
</template>
