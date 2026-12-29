<script setup lang="ts">
// A problem, or information that the user must know now, with its actions.
// `info`: it is not a problem.
defineProps<{ title?: string; info?: boolean }>()
</script>

<template>
  <UAlert
    :color="info ? 'info' : 'warning'"
    variant="subtle"
    :icon="info ? 'i-lucide-info' : 'i-lucide-triangle-alert'"
    role="status"
    :title="title"
    :orientation="$slots.actions ? 'horizontal' : 'vertical'"
    :ui="{ root: 'shrink-0 px-3 py-2', description: 'max-h-40 overflow-y-auto break-words whitespace-pre-line opacity-100 select-text' }"
  >
    <template #description>
      <slot />
    </template>
    <template
      v-if="$slots.actions"
      #actions
    >
      <slot name="actions" />
    </template>
  </UAlert>
</template>
