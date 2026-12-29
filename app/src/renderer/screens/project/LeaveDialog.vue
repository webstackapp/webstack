<script setup lang="ts">
// Removes a service from the project (SVC-24).
import { ref } from 'vue'
import type { Project } from '@shared/project'
import AppDialog from '../../components/AppDialog.vue'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'
import { useLeaving } from './leaving'
import LeavingChoices from './LeavingChoices.vue'

const props = defineProps<{ project: Project; instance: string; name: string }>()
const emit = defineEmits<{ close: [] }>()
const services = useServicesStore()
const { rows, choices, finish } = useLeaving(() => props.project, props.instance)
const error = ref<string | null>(null)
const busy = ref(false)

async function leave(): Promise<void> {
  busy.value = true
  const drop = await finish()
  error.value = typeof drop === 'string' ? drop : await services.detach(props.project.id, props.instance, drop[props.instance] ?? [])
  busy.value = false
  if (error.value === null) emit('close')
}
</script>

<template>
  <AppDialog
    :title="text.services.leave.title(name, project.name)"
    @close="$emit('close')"
  >
    <p>{{ text.services.leave.text }}</p>
    <LeavingChoices
      :rows="rows"
      :choices="choices"
      @choose="(id, choice) => (choices[id] = choice)"
    />
    <p
      v-if="error"
      class="text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        color="error"
        :label="text.common.remove"
        :loading="busy"
        @click="leave"
      />
    </template>
  </AppDialog>
</template>
