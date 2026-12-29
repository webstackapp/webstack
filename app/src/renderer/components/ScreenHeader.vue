<script setup lang="ts">
// The top of each screen: a title, an optional state, and the main actions at the right.
defineProps<{ title: string }>()
</script>

<template>
  <header class="flex h-14 shrink-0 items-center gap-2 border-b border-default px-6 max-[60rem]:px-4">
    <h2
      class="truncate text-base font-semibold text-highlighted"
      :title="title"
    >
      {{ title }}
    </h2>
    <slot name="state" />
    <span class="flex-1" />
    <slot />
  </header>
</template>
