<script setup lang="ts">
// Keep, export or delete, for each database of the project (PRJ-52).
import { text } from '../../text'
import type { Choice, LeavingRow } from './leaving'

defineProps<{ rows: LeavingRow[]; choices: Record<string, Choice> }>()
const emit = defineEmits<{ choose: [id: string, choice: Choice] }>()
</script>

<template>
  <div
    v-if="rows.length"
    class="space-y-3"
  >
    <URadioGroup
      v-for="r in rows"
      :key="r.id"
      orientation="horizontal"
      :legend="r.label"
      :items="r.options"
      :model-value="choices[r.id] ?? 'keep'"
      @update:model-value="emit('choose', r.id, $event as Choice)"
    />
    <p class="text-xs text-muted">
      {{ text.services.leave.kept }}
    </p>
  </div>
</template>
