<script setup lang="ts">
// Compiled PHP extensions of the user (PHP-12).
import { computed, ref, watch } from 'vue'
import { windowsCompiler } from '@shared/php-lines'
import type { CustomExtension, Project } from '@shared/project'
import AppDialog from '../../../components/AppDialog.vue'
import { useProjectsStore } from '../../../stores/projects'
import { useSystemStore } from '../../../stores/system'
import { text } from '../../../text'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const system = useSystemStore()
const t = text.php

const line = computed(() => props.project.php!.line)
const list = computed(() => props.project.php!.custom_extensions)
const windows = computed(() => system.app!.platform === 'win32')
const hint = computed(() => {
  // PHP for Windows is always x64.
  const arch = windows.value ? 'x64' : system.app!.arch
  return t.customHint(windows.value ? '.dll' : '.so', line.value, arch, windows.value ? windowsCompiler(line.value) : null)
})

/** `add`, or the ID of the extension that changes now. PHP can need some seconds for the check. */
const busy = ref<string | null>(null)
const error = ref<string | null>(null)
watch(line, () => (error.value = null))
const removing = ref<CustomExtension | null>(null)

async function run(key: string, work: () => Promise<string | null>): Promise<void> {
  busy.value = key
  error.value = null
  error.value = await work()
  busy.value = null
}
const toggle = (e: CustomExtension, on: boolean): Promise<void> => run(e.id, () => projects.switchExtension(props.project.id, e.id, on))
function remove(e: CustomExtension): void {
  removing.value = null
  void run(e.id, () => projects.removeExtension(props.project.id, e.id))
}
</script>

<template>
  <section
    class="mt-5"
    :aria-label="t.custom"
  >
    <header class="mb-2 flex h-8 items-center justify-between">
      <h3 class="font-semibold text-highlighted">
        {{ t.custom }}
      </h3>
      <UButton
        color="neutral"
        variant="outline"
        icon="i-lucide-plus"
        :label="t.customAdd"
        :loading="busy === 'add'"
        :disabled="busy !== null"
        @click="run('add', () => projects.addExtension(project.id))"
      />
    </header>
    <p class="text-xs text-muted">
      {{ hint }} {{ windows ? t.customDlls : '' }}
    </p>
    <p
      v-if="error"
      class="mt-2 text-xs break-words whitespace-pre-line text-error select-text"
      role="alert"
    >
      {{ error }}
    </p>
    <ul
      v-if="list.length"
      class="mt-2 divide-y divide-default"
    >
      <li
        v-for="e in list"
        :key="e.id"
        class="flex items-center justify-between gap-4 py-2"
      >
        <!-- PHP cannot load a file of a different line, so it can only go off. -->
        <UCheckbox
          :model-value="e.on"
          :label="e.file"
          :description="e.line === line ? t.customLine(e.line) : t.customOther(e.line, line)"
          :disabled="busy !== null || (!e.on && e.line !== line)"
          :ui="{ description: e.line === line ? 'text-xs' : 'text-xs text-warning' }"
          @update:model-value="toggle(e, $event === true)"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-trash-2"
          :aria-label="t.customRemove(e.file)"
          :disabled="busy !== null"
          @click="removing = e"
        />
      </li>
    </ul>
    <AppDialog
      v-if="removing"
      :title="t.customRemoveTitle(removing.file)"
      @close="removing = null"
    >
      <p>{{ t.customRemoveText }}</p>
      <template #footer>
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.cancel"
          @click="removing = null"
        />
        <UButton
          color="error"
          :label="text.common.remove"
          @click="remove(removing)"
        />
      </template>
    </AppDialog>
  </section>
</template>
