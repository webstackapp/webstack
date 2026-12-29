<script setup lang="ts">
// One line of the System screen: a mark, a name, the state and its actions.
import { text } from '../text'
import StateIcon from './StateIcon.vue'

defineProps<{ mark: 'ok' | 'bad' | 'off'; label: string; detail?: string; error?: string | null }>()
const states = { ok: 'running', bad: 'degraded', off: 'stopped' } as const
</script>

<template>
  <li class="flex min-h-11 items-center gap-3 py-1.5 pr-2 pl-4">
    <StateIcon
      :state="states[mark]"
      :label="text.system.marks[mark]"
    />
    <span class="w-40 shrink-0 font-medium text-highlighted">{{ label }}</span>
    <span class="min-w-0 flex-1 break-words whitespace-pre-line text-muted select-text">
      {{ detail }}
      <span
        v-if="error"
        class="block text-error"
        role="alert"
      >{{ error }}</span>
    </span>
    <span class="flex shrink-0 gap-1"><slot /></span>
  </li>
</template>
