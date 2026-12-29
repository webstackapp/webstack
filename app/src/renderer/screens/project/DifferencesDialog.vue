<script setup lang="ts">
// "Detect again": what is different from the settings (PRJ-24).
import { ref, shallowRef } from 'vue'
import type { Difference } from '@shared/detect'
import type { Project } from '@shared/project'
import { call } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { useProjectsStore } from '../../stores/projects'
import { text } from '../../text'

const props = defineProps<{ project: Project }>()
const emit = defineEmits<{ close: [] }>()
const projects = useProjectsStore()
const t = text.differences

const list = shallowRef<Difference[] | null>(null)
const chosen = ref<Record<string, boolean>>({})
const error = ref<string | null>(null)
const busy = ref(false)
const key = (d: Difference): string => `${d.field} ${d.found}`

async function look(): Promise<Difference[]> {
  const r = await call('projects:differences', props.project.id)
  error.value = r.ok ? null : r.error.message
  return r.ok ? r.value : []
}
void look().then((found) => {
  chosen.value = Object.fromEntries(found.map((d) => [key(d), true]))
  list.value = found
})

function show(field: Difference['field'], value: string): string {
  if (field === 'mode') return text.web.modes[value as Project['mode']]
  if (field === 'url_handling') return text.web.urlHandlingOptions[value as Project['web']['url_handling']]
  return value || t.empty
}

async function use(): Promise<void> {
  busy.value = true
  for (const k of (list.value ?? []).map(key).filter((x) => chosen.value[x])) {
    // Each change can give the next ones a different content, for example the list of commands.
    const next = (await look()).find((d) => key(d) === k)
    if (next && error.value === null) error.value = await projects.update(props.project.id, next.patch)
    if (error.value !== null) break
  }
  busy.value = false
  if (error.value === null) emit('close')
}
</script>

<template>
  <AppDialog
    :title="t.title"
    @close="$emit('close')"
  >
    <p v-if="!list">
      {{ t.looking }}
    </p>
    <p v-else-if="!list.length && !error">
      {{ t.none }}
    </p>
    <UCheckbox
      v-for="d in list"
      :key="key(d)"
      v-model="chosen[key(d)]"
      :label="t.fields[d.field]"
      :description="t.change(d.now === null ? null : show(d.field, d.now), show(d.field, d.found))"
      :ui="{ description: 'break-all' }"
    />
    <p
      v-if="error"
      class="whitespace-pre-line text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="list?.length ? text.common.cancel : text.common.close"
        @click="$emit('close')"
      />
      <UButton
        v-if="list?.length"
        :label="t.use"
        :loading="busy"
        :disabled="!list.some((d) => chosen[key(d)])"
        @click="use"
      />
    </template>
  </AppDialog>
</template>
