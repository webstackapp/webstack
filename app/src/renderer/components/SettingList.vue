<script setup lang="ts">
// A setting that is a list: its name and help above, the entries and a form to add one below.
import { computed, inject } from 'vue'
import { fieldStates } from '../composables'

const props = defineProps<{ label: string; name: string; hint?: string; code?: string; error?: string | null }>()
const states = inject(fieldStates, null)
const error = computed(() => props.error || states?.errors[props.name])
</script>

<template>
  <section class="py-3">
    <h4 class="text-sm font-medium text-highlighted">
      {{ label }}
    </h4>
    <p
      v-if="hint || code"
      class="text-xs text-muted"
    >
      {{ hint }} <code
        v-if="code"
        class="rounded bg-elevated px-1 text-[0.7rem] select-text"
      >{{ code }}</code>
    </p>
    <ul class="mt-2 divide-y divide-default rounded-lg border border-default">
      <slot />
      <li
        v-if="$slots.add"
        class="p-1.5"
      >
        <slot name="add" />
      </li>
    </ul>
    <p
      v-if="error"
      class="mt-1 text-xs whitespace-pre-line text-error"
      role="alert"
    >
      {{ error }}
    </p>
  </section>
</template>
