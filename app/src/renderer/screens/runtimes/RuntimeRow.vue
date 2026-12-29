<script setup lang="ts">
// One version of a build, with its download, its update and its actions.
import { computed } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { bytes, percent } from '@shared/format'
import { isActive, type RuntimeLine, type RuntimePackage } from '@shared/runtimes'
import { useRuntimesStore } from '../../stores/runtimes'
import { text } from '../../text'

const props = defineProps<{
  pkg: RuntimePackage
  line: RuntimeLine
  eol: boolean
  /** New projects use it. Null: this package has no default. */
  isDefault: boolean | null
}>()
const emit = defineEmits<{ install: []; uninstall: []; 'make-default': [] }>()
const runtimes = useRuntimesStore()
const t = text.runtimes

const build = computed(() => props.line.installed ?? props.line.newest)
const download = computed(() => runtimes.downloads.find((d) => d.package === props.pkg.id && d.line === props.line.line && isActive(d)))
const progress = computed(() => (download.value ? percent(download.value.bytes, download.value.total) : 0))
const phase = computed(() => {
  const d = download.value
  if (!d) return ''
  return d.state === 'waiting' ? text.downloads.states.waiting : d.phase === 'download' ? `${progress.value}%` : text.downloads.phases[d.phase]
})
const use = computed(() => {
  const { installed, newest, used_by } = props.line
  if (!installed) return newest ? t.download(bytes(newest.size)) : (props.line.reason ?? '')
  if (props.pkg.required) return t.usedBy([text.appName])
  return used_by.length ? t.usedBy(used_by) : t.unused
})
const menu = computed<DropdownMenuItem[][]>(() => [
  ...(props.isDefault === false ? [[{ label: t.makeDefault, icon: 'i-lucide-star', onSelect: () => emit('make-default') }]] : []),
  ...(props.pkg.required ? [] : [[{ label: t.uninstall, icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => emit('uninstall') }]]),
])
</script>

<template>
  <li class="flex min-h-11 items-center gap-3 py-1.5 pr-2 pl-4">
    <span class="w-28 shrink-0 font-medium text-highlighted max-[60rem]:w-22">{{ pkg.name }} {{ line.line }}</span>
    <span class="w-20 shrink-0 truncate text-muted select-text max-[60rem]:w-18">{{ build?.version }}</span>
    <template v-if="download">
      <UProgress
        class="flex-1"
        size="xs"
        :aria-label="`${pkg.name} ${line.line}`"
        :model-value="progress"
      />
      <span class="w-16 shrink-0 text-right text-xs text-muted">{{ phase }}</span>
      <UButton
        color="neutral"
        variant="ghost"
        :label="text.common.cancel"
        @click="runtimes.cancel(download.id)"
      />
    </template>
    <template v-else>
      <span
        v-if="line.installed"
        class="w-16 shrink-0 text-muted max-[60rem]:hidden"
      >{{ bytes(line.installed.size) }}</span>
      <span class="min-w-0 flex-1 break-words text-muted">{{ use }}</span>
      <UBadge
        v-if="eol"
        color="warning"
        variant="subtle"
        :label="t.eol"
      />
      <UBadge
        v-if="isDefault"
        variant="subtle"
        :label="t.default"
      />
      <UBadge
        v-if="!build"
        color="neutral"
        variant="subtle"
        :label="t.unavailable"
      />
      <UButton
        v-if="line.update || (line.newest && !line.installed)"
        color="neutral"
        variant="outline"
        :icon="line.update ? 'i-lucide-arrow-up' : 'i-lucide-download'"
        :label="line.update ? t.update(line.newest!.version) : t.install"
        :aria-label="(line.update ? t.updateName : t.installName)(pkg.name, line.line)"
        @click="$emit('install')"
      />
      <UDropdownMenu
        v-if="line.installed && menu.length"
        :items="menu"
        :content="{ align: 'end' }"
      >
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-ellipsis"
          :aria-label="t.moreName(pkg.name, line.line)"
        />
      </UDropdownMenu>
    </template>
  </li>
</template>
