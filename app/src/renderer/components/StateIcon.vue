<script setup lang="ts">
import { text } from '../text'
import { STATE_STYLE, type UiState } from './state'

// `label` replaces the name of the state.
defineProps<{ state: UiState; label?: string }>()
</script>

<template>
  <span
    role="img"
    class="inline-flex shrink-0"
    :aria-label="label ?? text.states[state]"
    :title="label ?? text.states[state]"
  >
    <UIcon
      :name="STATE_STYLE[state].icon"
      class="size-4"
      :class="STATE_STYLE[state].tint"
    />
  </span>
</template>
