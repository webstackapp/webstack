<script setup lang="ts">
// A text or number field. It sends `commit` when the user leaves the field or
// presses Enter, and only if the value is different.
import { ref, watch } from 'vue'

const props = defineProps<{ value: string | number; type?: 'text' | 'number'; unit?: string; placeholder?: string }>()
const emit = defineEmits<{ commit: [value: string] }>()

const draft = ref(String(props.value))
watch(
  () => props.value,
  (v) => (draft.value = String(v)),
)

function commit(): void {
  if (draft.value !== String(props.value)) emit('commit', draft.value)
}
</script>

<template>
  <UInput
    :model-value="draft"
    :type="type ?? 'text'"
    :placeholder="placeholder"
    spellcheck="false"
    autocomplete="off"
    :class="type === 'number' || unit ? 'w-28' : 'w-full'"
    @update:model-value="draft = String($event)"
    @blur="commit"
    @keydown.enter="commit"
  >
    <template
      v-if="unit"
      #trailing
    >
      <span class="text-xs text-muted">{{ unit }}</span>
    </template>
  </UInput>
</template>
