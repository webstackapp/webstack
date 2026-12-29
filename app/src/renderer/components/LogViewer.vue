<script setup lang="ts">
// The log viewer: one log, or all logs of a project by time.
import { computed, nextTick, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import type { LogLevel } from '@shared/log'
import { call, errorOf } from '../api'
import { filterLines, MAX_LINES, useLogs } from '../logs'
import { useSystemStore } from '../stores/system'
import { text } from '../text'

const props = defineProps<{ project: string | null; start?: string }>()
const t = text.logs
const system = useSystemStore()
/** Not a file name. */
const ALL = '*'

const names = shallowRef<readonly string[]>([])
const source = ref(props.start ?? ALL)
const words = ref('')
const level = ref<Exclude<LogLevel, 'debug'> | 'all'>('all')
const problem = ref<string | null>(null)

/** A project that starts for the first time makes new files. */
async function list(): Promise<void> {
  const found = await call('logs:sources', props.project)
  if (found.join() !== names.value.join()) names.value = found
}
void list()
const timer = setInterval(() => void list(), 3000)
onUnmounted(() => clearInterval(timer))

const followed = computed<readonly string[]>((old) => {
  const next = source.value === ALL ? names.value : [source.value]
  return old && old.join() === next.join() ? old : next
})
const { lines, paused, error, cut, clear } = useLogs(props.project, followed)
const shown = computed(() => filterLines(lines.value, words.value, level.value === 'all' ? null : level.value))

const options = computed(() => [
  { value: ALL, label: t.combined },
  ...[...new Set([...names.value, ...(source.value === ALL ? [] : [source.value])])].map((value) => ({ value, label: t.source(value) })),
])
const levels = (['all', 'error', 'warn', 'info'] as const).map((value) => ({ value, label: t.levels[value] }))

// The view stays at the end, until the user scrolls up.
const box = useTemplateRef<HTMLElement>('box')
const atEnd = ref(true)
function onScroll(): void {
  const el = box.value!
  atEnd.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}
async function toEnd(): Promise<void> {
  await nextTick()
  box.value?.scrollTo({ top: box.value.scrollHeight })
}
watch(shown, () => {
  if (atEnd.value) void toEnd()
})

async function act(channel: 'logs:open' | 'logs:reveal'): Promise<void> {
  problem.value = await errorOf(call(channel, props.project, source.value))
}
const files = computed(() => [
  { label: t.open, icon: 'i-lucide-external-link', onSelect: () => void act('logs:open') },
  { label: system.revealText, icon: 'i-lucide-folder-open', onSelect: () => void act('logs:reveal') },
])

const clock = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium' })
const row = { error: 'bg-error/10', warn: 'bg-warning/10', info: '', debug: '' }
const tint = { error: 'text-error', warn: 'text-warning', info: '', debug: 'text-muted' }
</script>

<template>
  <div class="flex min-h-72 flex-1 flex-col">
    <div class="flex items-center gap-2 border-b border-default px-4 py-2">
      <USelect
        v-model="source"
        class="w-44 shrink-0 max-[60rem]:w-32"
        :items="options"
        :aria-label="t.sourceLabel"
      />
      <USelect
        v-model="level"
        class="w-44 shrink-0 max-[60rem]:w-32"
        :items="levels"
        :aria-label="t.level"
      />
      <UInput
        v-model="words"
        type="search"
        icon="i-lucide-search"
        class="min-w-0 flex-1"
        :placeholder="t.filter"
        :aria-label="t.filter"
      />
      <span class="flex shrink-0 items-center gap-1.5 text-xs text-muted">
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="paused ? 'bg-warning' : 'bg-success'"
        />
        {{ paused ? t.paused : t.live }}
      </span>
      <UButton
        color="neutral"
        variant="ghost"
        :icon="paused ? 'i-lucide-play' : 'i-lucide-pause'"
        :label="paused ? t.resume : t.pause"
        :aria-label="paused ? t.resume : t.pause"
        :ui="{ label: 'max-[60rem]:hidden' }"
        @click="paused = !paused"
      />
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-eraser"
        :label="t.clear"
        :aria-label="t.clear"
        :ui="{ label: 'max-[60rem]:hidden' }"
        @click="clear"
      />
      <UDropdownMenu
        :items="files"
        :content="{ align: 'end' }"
      >
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-ellipsis"
          :aria-label="text.common.more"
          :disabled="source === ALL"
        />
      </UDropdownMenu>
    </div>
    <p
      v-if="problem || error"
      class="px-4 pt-2 text-error"
      role="alert"
    >
      {{ problem || error }}
    </p>
    <div class="relative min-h-0 flex-1">
      <div
        ref="box"
        role="log"
        tabindex="0"
        :aria-label="t.lines"
        class="h-full overflow-y-auto py-2 font-mono text-xs leading-5 select-text"
        @scroll.passive="onScroll"
      >
        <p
          v-if="!shown.length"
          class="px-4 font-sans text-muted"
        >
          {{ lines.length ? t.noMatch : t.empty }}
        </p>
        <p
          v-if="cut"
          class="px-4 font-sans text-muted"
        >
          {{ text.processes.cut(MAX_LINES) }}
        </p>
        <div
          v-for="l in shown"
          :key="l.key"
          class="flex gap-4 px-4"
          :class="l.level && row[l.level]"
        >
          <time
            class="w-16 shrink-0 text-muted"
            :title="l.time === null ? undefined : new Date(l.time).toLocaleString()"
          >{{ l.time === null ? '' : clock.format(l.time) }}</time>
          <span
            v-if="source === ALL"
            class="w-28 shrink-0 truncate text-muted"
            :title="t.source(l.source)"
          >{{ t.source(l.source) }}</span>
          <span
            class="min-w-0 flex-1 break-words whitespace-pre-wrap"
            :class="l.level && tint[l.level]"
          >{{ l.text }}</span>
        </div>
      </div>
      <UButton
        v-if="!atEnd"
        color="neutral"
        variant="outline"
        icon="i-lucide-arrow-down-to-line"
        class="absolute right-6 bottom-4 shadow-md"
        :label="t.toEnd"
        @click="toEnd"
      />
    </div>
  </div>
</template>
