<script setup lang="ts">
// One setting: its name and help at the left, its control at the right. With
// `name`, it shows the error and the "Saved" sign of that field (useFieldErrors).
import { computed, inject } from 'vue'
import { fieldStates } from '../composables'
import { text } from '../text'

const props = defineProps<{
  label: string
  name?: string
  hint?: string
  /** The directive that the setting writes (WEB-42). */
  code?: string
  /** The default, when the value is different from it. */
  changed?: string | undefined
  error?: string | null | undefined
}>()
defineEmits<{ reset: [] }>()

const states = inject(fieldStates, null)
const message = computed(() => props.error || (props.name && states?.errors[props.name]) || undefined)
const saved = computed(() => props.name !== undefined && states?.saved.value === props.name)
</script>

<template>
  <UFormField
    :label="label"
    :description="hint || code"
    :error="message"
    :ui="{
      root: 'flex items-start gap-6 py-3 max-[60rem]:flex-col max-[60rem]:gap-2',
      wrapper: 'min-w-0 flex-1 pt-1 max-[60rem]:pt-0',
      labelWrapper: 'justify-start gap-2',
      label: 'text-sm text-highlighted',
      description: 'text-xs',
      container: 'mt-0 w-72 shrink-0 max-[60rem]:w-full',
      error: 'mt-1 text-xs whitespace-pre-line',
    }"
  >
    <template #hint>
      <UTooltip
        v-if="changed !== undefined"
        :text="text.common.resetHint(changed)"
      >
        <UButton
          size="xs"
          variant="soft"
          icon="i-lucide-undo-2"
          class="py-0"
          :label="text.common.changed"
          :aria-label="text.common.reset(label, changed)"
          @click="$emit('reset')"
        />
      </UTooltip>
      <span
        class="text-xs text-success"
        aria-live="polite"
      >{{ saved ? text.common.saved : '' }}</span>
    </template>
    <template
      v-if="hint || code"
      #description
    >
      {{ hint }} <code
        v-if="code"
        class="rounded bg-elevated px-1 text-[0.7rem] select-text"
      >{{ code }}</code>
    </template>
    <div class="flex min-h-7 items-center justify-end gap-2 max-[60rem]:justify-start">
      <slot />
    </div>
    <template
      v-if="message"
      #error
    >
      <span role="alert">{{ message }}</span>
    </template>
  </UFormField>
</template>
