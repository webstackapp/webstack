<script setup lang="ts">
// Software that builds need outside the data folder, with an install
// button and the licence link. The list is empty on most systems.
import { reactive } from 'vue'
import { VC_RUNTIME_LICENCE, type SystemDependency } from '@shared/runtimes'
import { useRuntimesStore } from '../stores/runtimes'
import { text } from '../text'
import StatusRow from './StatusRow.vue'

const runtimes = useRuntimesStore()
const t = text.system.dependencies
const errors = reactive<Record<string, string | null>>({})

const installs = (d: SystemDependency): boolean => runtimes.active.some((x) => x.package === d.id)
function detail(d: SystemDependency): string {
  if (installs(d)) return t.installing
  if (!d.version) return t.missing
  return d.ok || !d.minimum ? t.version(d.version) : t.old(d.version, d.minimum)
}
async function install(d: SystemDependency): Promise<void> {
  // The catalog can be old, but the signature of the vendor protects the file.
  errors[d.id] = await runtimes.installSysdep(d.id, { allow_expired: true })
}
</script>

<template>
  <ul class="divide-y divide-default rounded-lg border border-default">
    <StatusRow
      v-for="d in runtimes.view.sysdeps"
      :key="d.id"
      :mark="d.ok ? 'ok' : 'bad'"
      :label="d.name"
      :detail="detail(d)"
      :error="errors[d.id] ?? runtimes.errorOfSysdep(d.id)"
    >
      <template v-if="!d.ok">
        <a
          :href="VC_RUNTIME_LICENCE"
          target="_blank"
          class="px-2 text-xs leading-7 text-primary underline"
        >{{ text.runtimes.licence }}</a>
        <UButton
          color="neutral"
          variant="outline"
          :label="text.runtimes.install"
          :disabled="installs(d)"
          @click="install(d)"
        />
      </template>
    </StatusRow>
  </ul>
</template>
