<script setup lang="ts">
// Adds a service to a project, or a shared service that no project uses yet (SVC-10, SVC-11, SVC-20).
// With `move`, it asks where the databases of the project go (SVC-33).
import { computed, reactive, ref, watch } from 'vue'
import { bytes } from '@shared/format'
import type { Project } from '@shared/project'
import type { RuntimeLine } from '@shared/runtimes'
import { hasLines, isDatabase, loginProblem, SERVICE_NAMES, servicePackage, SERVICES, serviceTitle, type AttachInput, type InstanceView, type ServiceId } from '@shared/service'
import { call } from '../api'
import { useProjectsStore } from '../stores/projects'
import { useRuntimesStore } from '../stores/runtimes'
import { useServicesStore } from '../stores/services'
import { useSystemStore } from '../stores/system'
import { text } from '../text'
import AppDialog from './AppDialog.vue'
import InstallNeeds from './InstallNeeds.vue'

const props = defineProps<{ project: Project | null; service?: ServiceId; move?: InstanceView }>()
const emit = defineEmits<{ close: []; added: [id: string] }>()
const runtimes = useRuntimesStore()
const services = useServicesStore()
const system = useSystemStore()
const projects = useProjectsStore()
const t = text.services
/** Not a name of a database. */
const NEW = '*'

const linesOf = (service: ServiceId): readonly RuntimeLine[] =>
  runtimes.view.packages.find((p) => p.id === servicePackage(service, system.app!.platform))?.lines ?? []
const usable = (l: RuntimeLine): boolean => l.newest !== null || l.installed !== null
const instances = computed(() => services.view.instances)
/** The project uses it, or it is in the list. */
function isTaken(service: ServiceId, line: string): boolean {
  const same = instances.value.filter((i) => i.service === service && (!hasLines(service) || i.line === line))
  if (!props.project) return same.some((i) => i.project === null)
  const used = same.filter((i) => props.project!.services.some((s) => s.instance === i.id))
  return used.length === (service === 'mailpit' ? 1 : 2)
}
const freeLines = (service: ServiceId): RuntimeLine[] => {
  const all = linesOf(service).filter(usable)
  return (hasLines(service) ? all : all.slice(0, 1)).filter((l) => !isTaken(service, l.line))
}
/** A service that this system does not have shows with that note (SVC-4). */
const choices = computed(() =>
  SERVICES.flatMap((value) => {
    const lines = linesOf(value)
    if (!lines.length) return []
    if (!lines.some(usable)) return [{ value, label: t.dialog.unavailable(SERVICE_NAMES[value]), icon: t.icons[value], disabled: true }]
    return freeLines(value).length ? [{ value, label: SERVICE_NAMES[value], icon: t.icons[value], disabled: false }] : []
  }),
)
const lines = computed(() =>
  freeLines(form.service).map((l) => ({
    value: l.line, label: l.status === 'eol' ? text.eol(l.line) : l.line,
  })),
)
const first = props.move ? (freeLines(props.move.service).length ? props.move.service : undefined) : choices.value.find((c) => !c.disabled && (!props.service || c.value === props.service))?.value
const form = reactive({ service: first ?? props.service ?? ('mysql' as ServiceId), line: '', use: 'shared', database: NEW, name: '' })
const busy = ref(false)
const error = ref<string | null>(null)

/** A version that runs already saves memory, and an installed one saves a download. The project must be able to use it. */
function bestLine(): string {
  const free = freeLines(form.service).filter((l) => !props.project || !loginProblem(props.project, form.service, l.line))
  if (props.move) return (free.find((l) => l.line !== props.move!.line) ?? free[0])?.line ?? ''
  const used = free.find((l) => instances.value.some((i) => i.service === form.service && i.line === l.line && i.project === null))
  return (used ?? free.find((l) => l.installed) ?? free[0] ?? freeLines(form.service)[0])?.line ?? ''
}
watch(() => form.service, () => (form.line = bestLine()), { immediate: true })

const shared = computed(() => instances.value.find((i) => i.service === form.service && (!hasLines(form.service) || i.line === form.line) && i.project === null))
const own = computed(() => instances.value.find((i) => i.service === form.service && (!hasLines(form.service) || i.line === form.line) && i.project === props.project?.id))
/** What removed projects left. The project can have only one own service of a version. */
const left = computed(() =>
  props.move || own.value ? [] : instances.value.filter((i) => i.service === form.service && (!hasLines(form.service) || i.line === form.line) && i.left),
)
const instance = computed(() => left.value.find((i) => i.id === use.value) ?? (dedicated.value ? own.value : shared.value))
const uses = computed(() => {
  const names = (shared.value?.projects ?? []).filter((id) => id !== props.project?.id).map((id) => projects.byId(id)?.project.name ?? id)
  const used = (id?: string): boolean => id !== undefined && !!props.project?.services.some((s) => s.instance === id)
  return [
    { value: 'shared', label: t.dialog.useShared, description: t.dialog.useSharedHint(names), disabled: used(shared.value?.id) },
    { value: 'own', label: t.dialog.useOwn, description: t.dialog.useOwnHint, disabled: used(own.value?.id) },
    ...left.value.map((i) => ({ value: i.id, label: t.dialog.useLeft(i.project!), description: t.dialog.useLeftHint(i.databases.map((d) => d.name)), disabled: false })),
  ]
})
/** What the user wants, if it is free. */
const use = computed(() => (uses.value.find((u) => u.value === form.use && !u.disabled) ?? uses.value.find((u) => !u.disabled))?.value ?? 'shared')
const dedicated = computed(() => use.value !== 'shared')

const input = computed((): AttachInput => ({
  service: form.service, line: form.line, dedicated: dedicated.value && form.service !== 'mailpit', ...(left.value.some((i) => i.id === use.value) && { left: use.value }),
}))
const kept = computed(() => (instance.value?.kept ?? []).flatMap((k) => k.databases))
const databases = computed(() => [{ value: NEW, label: t.dialog.newDatabase }, ...kept.value.map((value) => ({ value, label: t.dialog.keptDatabase(value) }))])
/** The name that the app proposed last. The user can write a different one. */
let proposed = ''
watch(
  input,
  async (now) => {
    // The user selects a service that a project left because of its data.
    form.database = (now.left !== undefined ? kept.value[0] : undefined) ?? NEW
    if (!props.project || !isDatabase(now.service) || !now.line) return
    const name = await call('services:propose', props.project.id, now)
    if (now !== input.value) return
    if (form.name === proposed) form.name = name
    proposed = name
  },
  { immediate: true },
)

const moved = computed(() => props.project?.services.find((s) => s.instance === props.move?.id)?.account?.databases ?? [])
const usesPhp = computed(() => props.project?.mode === 'php' && props.project.php !== null)
const problem = computed(() => (props.project ? loginProblem(props.project, form.service, form.line) : null))
const line = computed(() => linesOf(form.service).find((l) => l.line === form.line))
const download = computed(() => (line.value && !line.value.installed ? line.value.newest : null))
const name = computed(() => serviceTitle(form.service, form.line))

async function add(): Promise<void> {
  if (busy.value || !form.line || problem.value) return
  const { project } = props
  // It can take minutes, so the Services tab shows it.
  if (props.move && project) {
    void services.move(project, props.move.id, { line: form.line, dedicated: dedicated.value })
    return emit('close')
  }
  busy.value = true
  const database = form.database === NEW ? form.name.trim() : form.database
  const r = await (project
    ? call('services:attach', project.id, { ...input.value, ...(isDatabase(form.service) && database ? { database } : {}) })
    : call('services:add', form.service, form.line)
  ).catch((e: Error) => ({ ok: false as const, error: { message: text.common.unexpected(e.message) } }))
  if (!r.ok) {
    busy.value = false
    error.value = r.error.message
    return
  }
  // The dialog showed the download. An old catalog needs a confirmation first, which the project and Runtimes screens have.
  if (download.value && !runtimes.view.catalog.expired) {
    void runtimes.install(servicePackage(form.service, system.app!.platform), form.line, { sysdeps: true })
  }
  emit('added', r.value)
  emit('close')
}
</script>

<template>
  <AppDialog
    :title="move ? t.move.title(serviceTitle(move.service, move.line)) : t.add"
    @close="$emit('close')"
  >
    <p v-if="!first">
      {{ choices.length || runtimes.view.packages.length ? t.dialog.noOthers : t.dialog.noCatalog }}
    </p>
    <form
      v-else
      id="add-service"
      class="space-y-4"
      @submit.prevent="add"
    >
      <p v-if="move">
        {{ t.move.text(moved) }}
      </p>
      <div class="flex gap-3">
        <UFormField
          v-if="!move"
          class="flex-1"
          :label="t.dialog.service"
        >
          <USelect
            v-model="form.service"
            class="w-full"
            :items="choices"
            :icon="t.icons[form.service]"
          />
        </UFormField>
        <UFormField
          v-if="hasLines(form.service)"
          class="w-28"
          :label="t.dialog.line"
        >
          <USelect
            v-model="form.line"
            class="w-full"
            :items="lines"
          />
        </UFormField>
      </div>
      <p
        v-if="problem"
        class="text-warning"
        role="status"
      >
        {{ problem }}
      </p>
      <p
        v-if="form.service === 'mailpit'"
        class="text-muted"
      >
        {{ t.mailHint }} {{ t.onlyVersion }}
      </p>
      <template v-else-if="project">
        <URadioGroup
          :legend="t.dialog.use"
          :items="uses"
          :model-value="use"
          @update:model-value="form.use = String($event)"
        />
        <p
          v-if="form.service === 'redis'"
          class="text-muted"
        >
          {{ dedicated ? '' : t.redisShared }} {{ usesPhp && project.php?.extensions.redis === undefined ? t.redisExtension : '' }}
        </p>
      </template>
      <div
        v-if="project && !move && isDatabase(form.service)"
        class="flex gap-3"
      >
        <UFormField
          v-if="databases.length > 1"
          class="flex-1"
          :label="t.dialog.database"
        >
          <USelect
            v-model="form.database"
            class="w-full"
            :items="databases"
          />
        </UFormField>
        <UFormField
          v-if="form.database === NEW"
          class="flex-1"
          :label="databases.length > 1 ? t.dialog.name : t.databaseName"
          :help="kept.includes(form.name.trim()) ? t.dialog.keptName : undefined"
        >
          <UInput
            v-model="form.name"
            class="w-full"
            spellcheck="false"
            autocomplete="off"
          />
        </UFormField>
      </div>
      <p
        v-if="move"
        class="text-muted"
      >
        {{ t.move.hint }}
      </p>
      <p
        v-if="download"
        class="text-muted"
      >
        {{ t.dialog.downloads(name, bytes(download.size)) }}
      </p>
      <InstallNeeds
        v-if="download"
        :needs="line!.needs"
      />
    </form>
    <p
      v-if="error"
      class="text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        v-if="first"
        type="submit"
        form="add-service"
        :label="move ? t.move.submit : text.common.add"
        :loading="busy"
        :disabled="!form.line || !!problem"
      />
    </template>
  </AppDialog>
</template>
