<script setup lang="ts">
// Node version and package manager (RT-2, PM-1 to PM-4). Each field saves when it changes.
import { computed, shallowRef } from 'vue'
import type { Detection } from '@shared/detect'
import type { Project } from '@shared/project'
import { PACKAGE_MANAGERS, toolLine, type PackageManager } from '@shared/tools'
import { call } from '../../../api'
import SettingRow from '../../../components/SettingRow.vue'
import ShimPath from '../../../components/ShimPath.vue'
import { useFieldErrors } from '../../../composables'
import { useProjectsStore } from '../../../stores/projects'
import { useRuntimesStore } from '../../../stores/runtimes'
import { useSettingsStore } from '../../../stores/settings'
import { useSystemStore } from '../../../stores/system'
import { text } from '../../../text'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const runtimes = useRuntimesStore()
const system = useSystemStore()
const settings = useSettingsStore()
const { errors, save } = useFieldErrors()
const t = text.node
const NONE = 'none'
const AUTO = 'auto'

const node = computed(() => props.project.node)
/** What the files of the project ask for. */
const found = shallowRef<Detection | null>(null)
void call('projects:detect', props.project.root).then((r) => (found.value = r.ok ? r.value : null))

// Keep a line that the list does not have, so the menu shows the real value.
const lines = computed(() => {
  const line = node.value?.line
  const known = system.nodeOptions
  return [...(!line || known.some((o) => o.value === line) ? [] : [{ value: line, label: line }]), ...known, { value: NONE, label: t.unused }]
})
const lineHint = computed(() => found.value?.node && t.lineFound(found.value.node.file, found.value.node.wanted, found.value.node.value === node.value?.line))

const set = (field: string, patch: Partial<NonNullable<Project['node']>> | null): Promise<boolean> =>
  save(field, projects.update(props.project.id, { node: patch }))

/** The version that `package.json` asks for, if the package manager is the same. */
const foundPm = computed(() => found.value?.package_manager)
const lineOf = (pm: PackageManager): string | null => (foundPm.value?.value.pm === pm ? foundPm.value.value.line : null)
const managers = PACKAGE_MANAGERS.map((value) => ({ value, label: text.packageManagers[value] }))
const pmHint = computed(() => {
  if (!foundPm.value) return undefined
  const { file, value } = foundPm.value
  return t.pmFound(file, value.line === null ? text.packageManagers[value.pm] : `${text.packageManagers[value.pm]} ${value.line}`)
})
const pmLines = computed(() => {
  const n = node.value
  if (!n || n.pm === 'npm') return []
  const { pm } = n
  const known = runtimes.view.packages.find((p) => p.id === pm)?.lines.filter((l) => l.newest || l.installed).map((l) => l.line) ?? []
  const automatic = toolLine({ php: null, node: { ...n, pm_line: null } }, pm, known)
  const all = n.pm_line === null || known.includes(n.pm_line) ? known : [n.pm_line, ...known]
  return [{ value: AUTO, label: t.pmLineAuto(automatic) }, ...all.map((value) => ({ value, label: value }))]
})

const first = computed(() => found.value?.node?.value ?? system.defaults.node)
function add(): void {
  const pm = foundPm.value?.value.pm ?? settings.settings!.defaults.package_manager
  if (first.value) void set('line', { line: first.value, pm, pm_line: lineOf(pm) })
}
</script>

<template>
  <UEmpty
    v-if="!node"
    variant="naked"
    icon="i-lucide-hexagon"
    :title="t.none"
    :description="errors.line ?? (first ? undefined : t.noList)"
    :actions="[{ label: t.add, disabled: !first, onClick: add }]"
  />
  <div
    v-else
    class="divide-y divide-default"
  >
    <SettingRow
      name="line"
      :label="t.line"
      :hint="lineHint ?? undefined"
    >
      <USelect
        class="w-full"
        :model-value="node.line"
        :items="lines"
        @update:model-value="set('line', $event === NONE ? null : { line: $event })"
      />
    </SettingRow>
    <SettingRow
      name="pm"
      :label="t.pm"
      :hint="pmHint"
    >
      <USelect
        class="w-full"
        :model-value="node.pm"
        :items="managers"
        @update:model-value="set('pm', { pm: $event, pm_line: lineOf($event) })"
      />
    </SettingRow>
    <SettingRow
      v-if="node.pm !== 'npm'"
      name="pm_line"
      :label="t.pmLine(text.packageManagers[node.pm])"
    >
      <USelect
        class="w-full"
        :model-value="node.pm_line ?? AUTO"
        :items="pmLines"
        @update:model-value="set('pm_line', { pm_line: $event === AUTO ? null : $event })"
      />
    </SettingRow>
    <ShimPath command="node" />
  </div>
</template>
