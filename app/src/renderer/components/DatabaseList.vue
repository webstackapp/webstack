<script setup lang="ts">
// Databases of an instance: import, export, open in a different program, delete (SVC-30, SVC-31).
import { computed, onUnmounted, ref } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { serviceTitle, type DatabaseView, type InstanceView } from '@shared/service'
import { call, errorOf } from '../api'
import { useProjectsStore } from '../stores/projects'
import { useServicesStore } from '../stores/services'
import { text } from '../text'
import AppDialog from './AppDialog.vue'

const props = defineProps<{
  instance: InstanceView
  databases: DatabaseView[]
  /** The project that shows the list. */
  project?: string
  /** Shows the project of each database. */
  owners?: boolean
}>()
const services = useServicesStore()
const projects = useProjectsStore()
const t = text.services
const error = ref<string | null>(null)
const dropping = ref<DatabaseView | null>(null)
/** The name of the database for the question before an import. */
const importing = ref<string | null>(null)
const busy = ref(false)

const result = computed(() => {
  const r = services.results[props.instance.id]
  const own = r?.database === undefined ? r?.project === props.project : props.databases.some((d) => d.name === r.database)
  return r && own ? r : null
})
const { id } = props.instance
const clear = (): void => void (services.results[id] = null)
onUnmounted(clear)
const jobOf = (db: string): 'import' | 'export' | 'move' | undefined => services.jobs[`${props.instance.id}/${db}`]
const nameOf = (id: string | null): string | null => (id === null ? null : (projects.byId(id)?.project.name ?? id))

function transfer(job: 'import' | 'export', db: string): void {
  error.value = null
  importing.value = null
  void services.transfer(job, props.instance.id, db)
}
async function open(db: string): Promise<void> {
  clear()
  error.value = await errorOf(call('services:open-client', props.instance.id, db))
}
async function drop(): Promise<void> {
  clear()
  busy.value = true
  error.value = await errorOf(call('services:drop-database', props.instance.id, dropping.value!.name))
  busy.value = false
  dropping.value = null
}
const menu = (d: DatabaseView): DropdownMenuItem[][] => [
  [{ label: t.openClient, icon: 'i-lucide-external-link', onSelect: () => void open(d.name) }],
  [{ label: t.delete, icon: 'i-lucide-trash-2', color: 'error', onSelect: () => void (dropping.value = d) }],
]
</script>

<template>
  <div>
    <ul class="divide-y divide-default rounded-lg border border-default">
      <li
        v-for="d in databases"
        :key="d.name"
        class="flex items-center gap-2 py-1.5 pr-1.5 pl-3"
      >
        <span
          class="min-w-0 truncate font-medium text-highlighted select-text"
          :title="d.name"
        >{{ d.name }}</span>
        <span
          v-if="owners"
          class="min-w-0 truncate text-muted"
        >{{ nameOf(d.project) ?? t.noProject }}</span>
        <span class="flex-1" />
        <UButton
          v-for="job in (['import', 'export'] as const)"
          :key="job"
          color="neutral"
          variant="ghost"
          :label="jobOf(d.name) === job ? t[`${job}s`] : t[job]"
          :aria-label="(job === 'import' ? t.importNamed : t.exportNamed)(d.name)"
          :loading="jobOf(d.name) === job"
          :disabled="!!jobOf(d.name) || !instance.version"
          @click="job === 'import' ? (importing = d.name) : transfer(job, d.name)"
        />
        <UDropdownMenu
          :items="menu(d)"
          :content="{ align: 'end' }"
        >
          <UButton
            color="neutral"
            variant="ghost"
            icon="i-lucide-ellipsis"
            :aria-label="t.moreNamed(d.name)"
            :disabled="!!jobOf(d.name)"
          />
        </UDropdownMenu>
      </li>
      <li
        v-if="!databases.length"
        class="px-3 py-2 text-muted"
      >
        {{ t.noDatabases }}
      </li>
      <li
        v-if="$slots.add"
        class="p-1.5"
      >
        <slot name="add" />
      </li>
    </ul>
    <p
      v-if="error || result"
      class="mt-1.5 break-words whitespace-pre-line select-text"
      :class="error || !result?.ok ? 'text-error' : 'text-muted'"
      :role="error || !result?.ok ? 'alert' : 'status'"
    >
      {{ error || result?.text }}
    </p>
    <AppDialog
      v-if="importing !== null"
      :title="t.importTitle(importing)"
      @close="importing = null"
    >
      <p class="whitespace-pre-line">
        {{ t.importText }}
      </p>
      <template #footer>
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.cancel"
          @click="importing = null"
        />
        <UButton
          :label="t.importChoose"
          @click="transfer('import', importing)"
        />
      </template>
    </AppDialog>
    <AppDialog
      v-if="dropping"
      :title="t.dropTitle(dropping.name)"
      @close="dropping = null"
    >
      <p>{{ t.dropText(serviceTitle(instance.service, instance.line), nameOf(dropping.project)) }}</p>
      <template #footer>
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.cancel"
          @click="dropping = null"
        />
        <UButton
          color="error"
          :label="t.delete"
          :loading="busy"
          @click="drop"
        />
      </template>
    </AppDialog>
  </div>
</template>
