<script setup lang="ts">
import { ref } from 'vue'
import type { Project } from '@shared/project'
import AppDialog from '../../components/AppDialog.vue'
import { useProjectsStore } from '../../stores/projects'
import { text } from '../../text'

const props = defineProps<{ project: Project }>()
const emit = defineEmits<{ close: [] }>()
const projects = useProjectsStore()
const name = ref(props.project.name)
const error = ref<string | null>(null)

async function save(): Promise<void> {
  error.value = await projects.update(props.project.id, { name: name.value.trim() })
  if (error.value === null) emit('close')
}
</script>

<template>
  <AppDialog
    :title="text.rename.title"
    @close="$emit('close')"
  >
    <form
      id="rename"
      @submit.prevent="save"
    >
      <UFormField
        :label="text.rename.name"
        :help="text.rename.note"
        :error="error ?? undefined"
      >
        <UInput
          v-model="name"
          class="w-full"
          maxlength="100"
        />
      </UFormField>
    </form>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        type="submit"
        form="rename"
        :label="text.common.save"
        :disabled="!name.trim()"
      />
    </template>
  </AppDialog>
</template>
