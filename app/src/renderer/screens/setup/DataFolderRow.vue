<script setup lang="ts">
// The data folder (DATA-4). The user can change it until the app has something in it.
import { ref, shallowRef } from 'vue'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'

/** `open`: no setup has started. */
defineProps<{ open: boolean }>()

const app = useSystemStore().app!
const t = text.setup.folder
const next = shallowRef<{ path: string; existing: boolean } | null>(null)
const error = ref<string | null>(null)
const working = ref(false)

async function select(): Promise<void> {
  const folder = await call('dialog:folder', t.dialog)
  if (!folder) return
  const check = call('data-folder:check', folder)
  error.value = await errorOf(check)
  next.value = null
  if (error.value !== null) return
  const r = await check
  if (r.ok) next.value = r.value
}

async function use(): Promise<void> {
  working.value = true
  // The app then starts again, so the dialog stays.
  error.value = await errorOf(call('data-folder:use', next.value!.path))
  if (error.value === null) return
  working.value = false
  next.value = null
}
</script>

<template>
  <div>
    <p class="break-words select-text">
      {{ text.setup.data(app.data_folder) }}
      <UButton
        v-if="open && app.data_folder_open"
        variant="link"
        size="xs"
        class="p-0"
        :label="t.change"
        @click="select"
      />
    </p>
    <p
      v-if="error"
      class="break-words text-error select-text"
      role="alert"
    >
      {{ error }}
    </p>
    <AppDialog
      v-if="next"
      :title="t.title"
      @close="working || (next = null)"
    >
      <p class="font-medium break-all text-highlighted select-text">
        {{ next.path }}
      </p>
      <p class="text-sm text-muted">
        {{ next.existing ? t.existing : t.empty }}
      </p>
      <template #footer>
        <UButton
          color="neutral"
          variant="ghost"
          :label="text.common.cancel"
          :disabled="working"
          @click="next = null"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="t.other"
          :disabled="working"
          @click="select"
        />
        <UButton
          :label="t.use"
          :loading="working"
          @click="use"
        />
      </template>
    </AppDialog>
  </div>
</template>
