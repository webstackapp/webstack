<script setup lang="ts">
// Lists each change before it goes (NFR-10).
import { computed } from 'vue'
import AppDialog from '../../components/AppDialog.vue'
import { OF_HELPER, useIntegrationStore } from '../../stores/integration'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'

/** `onlyHelper`: the helper, and what goes with it. */
const props = defineProps<{ onlyHelper?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const integration = useIntegrationStore()
const system = useSystemStore()
const t = text.system

const helper = computed(() => integration.system?.helper)
/** A helper that answers removes itself, so the system shows no dialog. */
const dialog = computed(() => (helper.value?.installed && (system.app?.platform === 'win32' || !helper.value.responding) ? system.accessText.dialog : null))
const changes = computed(() => [
  ...(!props.onlyHelper && integration.path && integration.path.state !== 'off' ? [t.path.remove] : []),
  ...(integration.trust?.stores ?? []).filter((s) => (s.state === 'trusted' || s.earlier) && (!props.onlyHelper || OF_HELPER.includes(s.store))).map((s) => t.removeTrust(t.stores[s.store])),
  ...(!props.onlyHelper && integration.atLogin ? [t.removeLogin] : []),
  // Without a block, there is nothing to remove from the file.
  ...(helper.value?.installed ? [...(integration.system?.hosts.state === 'off' ? [] : [t.removeHosts]), system.accessText.item] : []),
])

function remove(): void {
  emit('close')
  // The rows show the errors.
  void (props.onlyHelper ? integration.uninstall() : integration.removeAll())
}
</script>

<template>
  <AppDialog
    :title="onlyHelper ? system.accessText.removeQuestion : t.removeAll"
    @close="$emit('close')"
  >
    <ul class="list-disc pl-5">
      <li
        v-for="c in changes"
        :key="c"
      >
        {{ c }}
      </li>
    </ul>
    <p>{{ onlyHelper ? system.accessText.without : t.removeKeeps }}</p>
    <p v-if="dialog">
      {{ dialog }}
    </p>
    <!-- Cancel is first, so it gets the focus. -->
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        color="error"
        :label="text.common.remove"
        @click="remove"
      />
    </template>
  </AppDialog>
</template>
