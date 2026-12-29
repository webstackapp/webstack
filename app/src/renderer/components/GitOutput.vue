<script setup lang="ts">
// A Git command of the app: its state, its output, and what to do if Git needs
// an answer (GIT-2, GIT-6).
import { nextTick, useTemplateRef, watch } from 'vue'
import type { GitRun } from '@shared/git'
import { text } from '../text'
import Notice from './Notice.vue'

const props = defineProps<{ run: GitRun }>()
defineEmits<{ cancel: []; terminal: [] }>()
const t = text.git

// The last lines have the progress and the error.
const box = useTemplateRef<HTMLElement>('box')
watch(
  () => props.run.output,
  async () => {
    await nextTick()
    box.value?.scrollTo({ top: box.value.scrollHeight })
  },
  { immediate: true },
)
</script>

<template>
  <div class="space-y-2">
    <div class="flex items-center gap-2 text-xs">
      <UIcon
        class="size-4 shrink-0"
        :class="{ 'animate-spin': run.state === 'running', 'text-success': run.state === 'done', 'text-error': run.state === 'failed' }"
        :name="run.state === 'running' ? 'i-lucide-loader-circle' : run.state === 'done' ? 'i-lucide-circle-check' : 'i-lucide-circle-x'"
      />
      <p
        class="min-w-0 flex-1 break-all select-text"
        role="status"
      >
        <code>{{ run.command }}</code> {{ t.states[run.state] }}
      </p>
      <UButton
        v-if="run.state === 'running'"
        size="xs"
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        :aria-label="`${text.common.cancel}: ${run.command}`"
        @click="$emit('cancel')"
      />
    </div>
    <pre
      v-if="run.output"
      ref="box"
      tabindex="0"
      role="log"
      class="max-h-40 overflow-y-auto rounded-md bg-neutral-950 px-3 py-2 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-neutral-200 select-text"
      :aria-label="t.output"
    >{{ run.output }}</pre>
    <Notice v-if="run.needs_answer">
      {{ t.needsAnswer }}
      <template #actions>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-square-terminal"
          :label="t.runInTerminal"
          @click="$emit('terminal')"
        />
      </template>
    </Notice>
  </div>
</template>
