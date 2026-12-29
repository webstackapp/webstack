<script setup lang="ts">
// The data folder and the disk space that Webstack uses (APP-35, LOG-4).
import { computed, onUnmounted, ref, shallowRef } from 'vue'
import { bytes } from '@shared/format'
import { SETTINGS_SCHEMA, settingsSchema } from '@shared/settings'
import { DISK_CATEGORIES, type DiskUse, type MovePlan } from '@shared/storage'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import CommitInput from '../../components/CommitInput.vue'
import SettingRow from '../../components/SettingRow.vue'
import { useFieldErrors } from '../../composables'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'

const store = useSettingsStore()
const system = useSystemStore()
const { save } = useFieldErrors()
const t = text.settings.disk

const use = shallowRef<DiskUse | null>(null)
const total = computed(() => {
  if (!use.value) return t.counting
  const { sizes, free } = use.value
  return t.total(bytes(DISK_CATEGORIES.reduce((n, c) => n + sizes[c], 0)), free === null ? null : bytes(free))
})
const logs = computed(() => store.settings!.logs)
const defaults = settingsSchema.parse({ schema: SETTINGS_SCHEMA }).logs

async function count(): Promise<void> {
  use.value = await call('disk:use')
}
async function clear(): Promise<void> {
  await save('downloads', errorOf(call('disk:clear-downloads')))
  await count()
}
const plan = shallowRef<MovePlan | null>(null)
const folderError = ref<string | null>(null)
const working = ref(false)

async function selectFolder(): Promise<void> {
  const folder = await call('dialog:folder', t.moveDialog)
  if (!folder) return
  plan.value = null
  working.value = true
  const check = call('data-folder:check-move', folder)
  folderError.value = await errorOf(check)
  working.value = false
  const r = await check
  if (r.ok) plan.value = r.value
}
async function move(): Promise<void> {
  working.value = true
  // The app then starts again, so the dialog stays.
  folderError.value = await errorOf(call('data-folder:move', plan.value!.path))
  if (folderError.value === null) return
  working.value = false
  plan.value = null
}
const setLogs = (max_mb: number): Promise<boolean> => save('max_mb', store.update({ logs: { max_mb } }))

// The user can delete files in a different window, and come back.
void count()
window.addEventListener('focus', count)
onUnmounted(() => window.removeEventListener('focus', count))
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      :label="text.settings.dataFolder"
      :hint="system.app!.data_folder"
      :error="folderError"
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="system.revealText"
        @click="call('data-folder:reveal')"
      />
      <UButton
        color="neutral"
        variant="outline"
        :label="t.move"
        :aria-label="t.moveFolder"
        :title="use?.movable === false ? t.moveFixed : undefined"
        :disabled="!use?.movable"
        :loading="working && !plan"
        @click="selectFolder"
      />
    </SettingRow>
    <SettingRow
      v-if="use?.old"
      :label="t.oldFolder"
      :hint="t.oldFolderHint(use.old)"
    />
    <SettingRow :label="t.used">
      <span
        class="text-highlighted select-text"
        data-testid="disk-total"
      >{{ total }}</span>
    </SettingRow>
    <SettingRow
      v-for="c in DISK_CATEGORIES"
      :key="c"
      :name="c"
      :label="t.categories[c].label"
      :hint="t.categories[c].hint"
    >
      <span
        class="text-muted select-text"
        :data-testid="`disk-${c}`"
      >{{ use ? bytes(use.sizes[c]) : '' }}</span>
      <UButton
        v-if="c === 'downloads'"
        color="neutral"
        variant="outline"
        :label="t.clear"
        :aria-label="t.clearDownloads"
        :disabled="!use?.sizes.downloads"
        @click="clear"
      />
    </SettingRow>
    <SettingRow
      name="max_mb"
      :label="t.logSize"
      :hint="t.logSizeHint"
      :changed="logs.max_mb === defaults.max_mb ? undefined : `${defaults.max_mb} MB`"
      @reset="setLogs(defaults.max_mb)"
    >
      <CommitInput
        type="number"
        unit="MB"
        :value="logs.max_mb"
        @commit="setLogs(Number($event))"
      />
    </SettingRow>
    <AppDialog
      v-if="plan"
      :title="t.moveTitle"
      @close="working || (plan = null)"
    >
      <p class="font-medium break-all text-highlighted select-text">
        {{ plan.path }}
      </p>
      <template v-if="plan.enough">
        <p>{{ t.moveCopies(bytes(plan.size)) }}</p>
        <p class="text-sm text-muted">
          {{ t.moveUser }}
        </p>
      </template>
      <p
        v-else
        class="text-error"
        role="alert"
      >
        {{ t.moveNoSpace(bytes(plan.size), bytes(plan.free!)) }}
      </p>
      <template #footer>
        <UButton
          color="neutral"
          variant="ghost"
          :label="text.common.cancel"
          :disabled="working"
          @click="plan = null"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="text.setup.folder.other"
          :disabled="working"
          @click="selectFolder"
        />
        <UButton
          v-if="plan.enough"
          :label="t.move"
          :loading="working"
          @click="move"
        />
      </template>
    </AppDialog>
  </div>
</template>
