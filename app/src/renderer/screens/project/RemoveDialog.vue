<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Project } from '@shared/project'
import AppDialog from '../../components/AppDialog.vue'
import { useProjectsStore } from '../../stores/projects'
import { text } from '../../text'
import { useLeaving } from './leaving'
import LeavingChoices from './LeavingChoices.vue'

const props = defineProps<{ project: Project }>()
const emit = defineEmits<{ close: [] }>()
const route = useRoute()
const router = useRouter()
const projects = useProjectsStore()
const error = ref<string | null>(null)
const busy = ref(false)
const { rows, choices, finish } = useLeaving(() => props.project)

async function remove(): Promise<void> {
  busy.value = true
  const drop = await finish()
  error.value = typeof drop === 'string' ? drop : await projects.remove(props.project.id, drop)
  busy.value = false
  if (error.value !== null) return
  emit('close')
  // The project screen has no project now, so this component may be gone already.
  if (route.params.id === props.project.id) await router.push({ name: 'home' })
}
</script>

<template>
  <AppDialog
    :title="text.remove.title(project.name)"
    @close="$emit('close')"
  >
    <p class="break-words">
      {{ text.remove.keeps(project.root) }}
    </p>
    <p>{{ text.remove.deletes }}</p>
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
    <!-- Cancel is first, so it gets the focus. -->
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
        @click="remove"
      />
    </template>
  </AppDialog>
</template>
