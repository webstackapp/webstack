<script setup lang="ts">
// PHP version and settings (PHP-1 to PHP-4). Each field saves when it changes.
import { computed, ref, shallowRef, watch } from 'vue'
import { defaultWorkers, PHP_DEFAULTS, type PhpExtensionState, type Project } from '@shared/project'
import { call } from '../../../api'
import CommitInput from '../../../components/CommitInput.vue'
import SettingRow from '../../../components/SettingRow.vue'
import ShimPath from '../../../components/ShimPath.vue'
import { useFieldErrors } from '../../../composables'
import { useProjectsStore } from '../../../stores/projects'
import { useRuntimesStore } from '../../../stores/runtimes'
import { useSystemStore } from '../../../stores/system'
import { text } from '../../../text'
import CustomExtensions from './CustomExtensions.vue'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const system = useSystemStore()
const runtimes = useRuntimesStore()
const { errors, save } = useFieldErrors()
const t = text.php

const php = computed(() => props.project.php)
// Keep a line that the list does not have, so the menu shows the real value.
const lines = computed(() => {
  const line = php.value?.line
  const known = system.phpOptions
  return !line || known.some((o) => o.value === line) ? known : [{ value: line, label: line }, ...known]
})
const build = computed(() => {
  const line = runtimes.view.packages.find((p) => p.id === 'php')?.lines.find((l) => l.line === php.value?.line)
  return (line?.installed ?? line?.newest)?.version
})

/** Text fields of `php.ini`. */
const fields = [
  { key: 'memory_limit', label: t.memoryLimit, hint: t.memoryLimitHint, short: true },
  { key: 'max_execution_time', label: t.maxExecutionTime, hint: t.maxExecutionTimeHint, unit: text.common.seconds },
  { key: 'max_input_vars', label: t.maxInputVars, short: true },
  { key: 'error_reporting', label: t.errorReporting },
  { key: 'date.timezone', label: t.timezone, hint: t.timezoneHint, placeholder: t.timezoneDefault },
]
const switches = [
  { key: 'display_errors', label: t.displayErrors, on: 'On', off: 'Off' },
  { key: 'opcache.enable', label: t.opcache, hint: t.opcacheHint, on: '1', off: '0' },
] as const

const defaultOf = (key: string): string => (PHP_DEFAULTS as Record<string, string>)[key] ?? ''
const valueOf = (key: string): string => php.value!.settings[key] ?? defaultOf(key)
/** The project keeps only values that are different from the default. An empty field uses the default too. */
function set(key: string, value: string): Promise<boolean> {
  const settings = { ...php.value!.settings }
  const next = value.trim()
  if (next === '' || next === defaultOf(key)) delete settings[key]
  else settings[key] = next
  return save(key, projects.update(props.project.id, { php: { settings } }))
}
const changed = (key: string, show = defaultOf(key)): string | undefined => (valueOf(key) === defaultOf(key) ? undefined : show || t.timezoneDefault)

const workers = computed(() => defaultWorkers(system.app!.platform))
const setWorkers = (n: number): Promise<boolean> => save('workers', projects.update(props.project.id, { php: { workers: n } }))

// The build has the list, so it is empty until the build is installed (PHP-6).
const extensions = shallowRef<PhpExtensionState[] | null>(null)
watch(
  [() => props.project, () => runtimes.view],
  async () => (extensions.value = await call('projects:extensions', props.project.id)),
  { immediate: true },
)
const words = ref('')
// OPcache has a field of its own.
const optional = computed(() => extensions.value?.filter((e) => !e.always && e.name !== 'opcache' && e.name.includes(words.value.trim().toLowerCase())) ?? [])
const always = computed(() => extensions.value?.filter((e) => e.always).map((e) => e.name) ?? [])
const toggle = (name: string, on: boolean): Promise<boolean> =>
  save('extensions', projects.update(props.project.id, { php: { extensions: { ...php.value!.extensions, [name]: on } } }))

const add = (): Promise<boolean> =>
  save('line', projects.update(props.project.id, { php: { line: system.defaults.php, workers: workers.value } }))
</script>

<template>
  <UEmpty
    v-if="!php"
    variant="naked"
    icon="i-lucide-file-code"
    :title="t.none"
    :description="errors.line ?? undefined"
    :actions="[{ label: t.add, onClick: () => void add() }]"
  />
  <template v-else>
    <div class="divide-y divide-default">
      <SettingRow
        name="line"
        :label="t.line"
        :hint="build && t.lineHint(build)"
      >
        <USelect
          class="w-full"
          :model-value="php.line"
          :items="lines"
          @update:model-value="save('line', projects.update(project.id, { php: { line: $event, build: null } }))"
        />
      </SettingRow>
      <SettingRow
        v-for="f in fields"
        :key="f.key"
        :name="f.key"
        :label="f.label"
        :hint="f.hint"
        :code="f.key"
        :changed="changed(f.key)"
        @reset="set(f.key, '')"
      >
        <CommitInput
          :class="{ 'w-28': f.short }"
          :unit="f.unit"
          :value="valueOf(f.key)"
          :placeholder="f.placeholder"
          @commit="set(f.key, $event)"
        />
      </SettingRow>
      <SettingRow
        v-for="s in switches"
        :key="s.key"
        :name="s.key"
        :label="s.label"
        :hint="'hint' in s ? s.hint : undefined"
        :code="s.key"
        :changed="changed(s.key, text.common.on)"
        @reset="set(s.key, '')"
      >
        <USwitch
          :model-value="valueOf(s.key) === s.on"
          @update:model-value="set(s.key, $event ? s.on : s.off)"
        />
      </SettingRow>
      <SettingRow
        name="workers"
        :label="t.workers"
        :hint="t.workersHint"
        :changed="php.workers === workers ? undefined : String(workers)"
        @reset="setWorkers(workers)"
      >
        <CommitInput
          type="number"
          :value="php.workers"
          @commit="setWorkers(Number($event))"
        />
      </SettingRow>
      <ShimPath command="php" />
    </div>
    <section class="mt-5">
      <header class="mb-2 flex h-8 items-center justify-between">
        <h3 class="font-semibold text-highlighted">
          {{ t.extensions }}
        </h3>
        <UInput
          v-if="extensions"
          v-model="words"
          type="search"
          icon="i-lucide-search"
          class="w-44"
          :placeholder="t.extensionsFilter"
          :aria-label="t.extensionsFilter"
        />
      </header>
      <p
        v-if="!extensions"
        class="text-muted"
      >
        {{ t.extensionsMissing(php.line) }}
      </p>
      <template v-else>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-4 gap-y-2">
          <UCheckbox
            v-for="e in optional"
            :key="e.name"
            :model-value="e.on"
            :label="e.name"
            @update:model-value="toggle(e.name, $event === true)"
          />
        </div>
        <p
          v-if="errors.extensions"
          class="mt-1 text-xs text-error"
          role="alert"
        >
          {{ errors.extensions }}
        </p>
        <p
          v-if="always.length"
          class="mt-3 text-xs text-muted select-text"
        >
          {{ t.extensionsAlways(always) }}
        </p>
      </template>
    </section>
    <CustomExtensions
      v-if="extensions || php.custom_extensions.length"
      :project="project"
    />
  </template>
</template>
