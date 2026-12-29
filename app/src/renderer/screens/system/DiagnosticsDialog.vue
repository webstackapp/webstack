<script setup lang="ts">
// Shows the complete content of the diagnostics file before the user saves it (LOG-7).
import { computed, ref, shallowRef } from 'vue'
import type { DiagnosticsFile } from '@shared/diagnostics'
import { call } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { text } from '../../text'

defineEmits<{ close: [] }>()
const t = text.system.diagnostics

const files = shallowRef<DiagnosticsFile[]>([])
const selected = ref('versions.json')
const saving = ref(false)
const saved = ref<string | null>(null)
const error = ref<string | null>(null)

const tabs = computed(() => files.value.map(({ name }) => ({ label: name, value: name })))
const content = computed(() => files.value.find((f) => f.name === selected.value)?.text)

call('diagnostics:prepare').then(
  (list) => (files.value = list),
  (e: Error) => (error.value = text.common.unexpected(e.message)),
)

async function save(): Promise<void> {
  saving.value = true
  error.value = null
  const r = await call('diagnostics:save').finally(() => (saving.value = false))
  if (!r.ok) error.value = r.error.message
  else if (r.value) saved.value = r.value
}
</script>

<template>
  <AppDialog
    wide
    :title="t.title"
    @close="$emit('close')"
  >
    <p>{{ t.intro }}</p>
    <template v-if="files.length">
      <UTabs
        v-model="selected"
        variant="link"
        :items="tabs"
        :content="false"
        :aria-label="t.files"
      />
      <pre
        class="h-80 overflow-auto rounded-md border border-default bg-muted p-3 font-mono text-xs select-text"
        tabindex="0"
        :aria-label="selected"
      >{{ content || t.empty }}</pre>
    </template>
    <p
      v-else-if="!error"
      class="flex h-80 items-center justify-center gap-2 text-muted"
      role="status"
    >
      <UIcon
        name="i-lucide-loader-circle"
        class="size-4 animate-spin"
      />
      {{ t.preparing }}
    </p>
    <p
      v-if="error"
      class="text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <p
      v-if="saved"
      class="break-words select-text"
      role="status"
    >
      {{ t.saved(saved) }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="saved ? text.common.close : text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        :label="t.save"
        :loading="saving"
        :disabled="!files.length"
        @click="save"
      />
    </template>
  </AppDialog>
</template>
