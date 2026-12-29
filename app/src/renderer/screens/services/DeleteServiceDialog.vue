<script setup lang="ts">
// Deletes a service with its data. The user types the name first (SVC-17).
import { computed, ref } from 'vue'
import { instanceName, type InstanceView } from '@shared/service'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { useProjectsStore } from '../../stores/projects'
import { text } from '../../text'

const props = defineProps<{ instance: InstanceView }>()
const emit = defineEmits<{ close: [] }>()
const projects = useProjectsStore()
const t = text.services
const typed = ref('')
const error = ref<string | null>(null)
const busy = ref(false)

const name = computed(() => instanceName(props.instance))
const users = computed(() => props.instance.projects.map((id) => projects.byId(id)?.project.name ?? id))
const same = computed(() => typed.value.trim().toLowerCase() === name.value.toLowerCase())

async function remove(): Promise<void> {
  if (!same.value || busy.value) return
  busy.value = true
  error.value = await errorOf(call('services:delete', props.instance.id, typed.value))
  busy.value = false
  if (error.value === null) emit('close')
}
</script>

<template>
  <AppDialog
    :title="t.deleteTitle(name)"
    @close="$emit('close')"
  >
    <p v-if="users.length">
      {{ t.deleteUsed(users) }}
    </p>
    <form
      v-else
      id="delete-service"
      class="space-y-3"
      @submit.prevent="remove"
    >
      <p>{{ t.deleteText(instance.databases.map((d) => d.name)) }}</p>
      <UFormField :label="t.deleteType(name)">
        <UInput
          v-model="typed"
          class="w-full"
          spellcheck="false"
          autocomplete="off"
        />
      </UFormField>
    </form>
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
        :label="users.length ? text.common.close : text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        v-if="!users.length"
        type="submit"
        form="delete-service"
        color="error"
        :label="t.delete"
        :loading="busy"
        :disabled="!same"
      />
    </template>
  </AppDialog>
</template>
