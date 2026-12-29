<script setup lang="ts">
// A list of sections at the left and the selected section at the right.
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'

const props = defineProps<{
  label: string
  items: readonly { id: string; label: string; icon: string; note?: string; to: RouteLocationRaw }[]
  current: string
}>()
const links = computed(() =>
  props.items.map((i) => ({
    label: i.label,
    icon: i.icon,
    to: i.to,
    active: i.id === props.current,
    ...(i.note ? { badge: { label: i.note } } : {}),
  })),
)
</script>

<template>
  <div class="flex min-h-0 flex-1">
    <div class="w-52 shrink-0 overflow-y-auto border-r border-default p-3 max-[60rem]:p-2">
      <UNavigationMenu
        orientation="vertical"
        :aria-label="label"
        :items="links"
      />
    </div>
    <!-- A different section starts at its top. -->
    <div
      :key="current"
      class="min-w-0 flex-1 overflow-y-auto"
    >
      <div class="max-w-3xl px-6 py-4 max-[60rem]:px-4">
        <slot />
      </div>
    </div>
  </div>
</template>
