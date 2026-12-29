<script setup lang="ts">
// The output of a process or a task, with its colours (PROC-6). It follows the log file.
import { nextTick, ref, useTemplateRef, watch } from 'vue'
import { ansiSpans } from '../ansi'
import { MAX_LINES, useLogs } from '../logs'
import { text } from '../text'

const props = defineProps<{ project: string; source: string; label: string }>()
const { lines, error, cut, clear } = useLogs(props.project, ref([props.source]), { raw: true })
defineExpose({ clear })

// The view stays at the end, until the user scrolls up.
const box = useTemplateRef<HTMLElement>('box')
let atEnd = true
function onScroll(): void {
  const el = box.value!
  atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}
watch(lines, async () => {
  if (!atEnd) return
  await nextTick()
  box.value?.scrollTo({ top: box.value.scrollHeight })
})
</script>

<template>
  <div
    ref="box"
    role="log"
    tabindex="0"
    :aria-label="label"
    class="min-h-0 flex-1 overflow-y-auto bg-neutral-950 px-4 py-3 font-mono text-xs leading-5 text-neutral-200 select-text"
    @scroll.passive="onScroll"
  >
    <p
      v-if="error"
      class="text-red-400"
    >
      {{ error }}
    </p>
    <p
      v-else-if="!lines.length"
      class="font-sans text-neutral-400"
    >
      {{ text.processes.noOutput }}
    </p>
    <p
      v-if="cut"
      class="mb-1 font-sans text-neutral-400"
    >
      {{ text.processes.cut(MAX_LINES) }}
    </p>
    <div
      v-for="l in lines"
      :key="l.key"
      v-memo="[l.key]"
      class="min-h-5 break-words whitespace-pre-wrap"
    >
      <span
        v-for="(s, i) in ansiSpans(l.text)"
        :key="i"
        :style="s.style"
      >{{ s.text }}</span>
    </div>
  </div>
</template>
