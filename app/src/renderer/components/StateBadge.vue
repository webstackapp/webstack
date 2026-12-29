<script setup lang="ts">
import { text } from '../text'
import { STATE_STYLE, type UiState } from './state'

// `narrow`: a small window shows only the icon.
defineProps<{ state: UiState; narrow?: boolean }>()
</script>

<template>
  <UBadge
    :color="STATE_STYLE[state].color"
    variant="subtle"
    :icon="STATE_STYLE[state].icon"
    :aria-label="text.states[state]"
    :title="text.states[state]"
    :ui="{ leadingIcon: state === 'starting' || state === 'stopping' ? 'motion-safe:animate-spin' : '' }"
  >
    <span :class="{ 'max-[60rem]:sr-only': narrow }">{{ text.states[state] }}</span>
  </UBadge>
</template>
