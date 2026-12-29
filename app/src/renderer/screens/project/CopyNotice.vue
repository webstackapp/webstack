<script setup lang="ts">
// The databases that a move left in a different instance (SVC-33).
import { ref } from 'vue'
import type { Project } from '@shared/project'
import { copyIn, instanceTitle, type Account, type InstanceView } from '@shared/service'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'

const props = defineProps<{ project: Project; instance: InstanceView; account: Account }>()
const services = useServicesStore()
const t = text.services.move
const deleting = ref<InstanceView | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

const placeOf = (i: InstanceView): string => t.place(instanceTitle(i), i.project !== null)
const databasesOf = (i: InstanceView): string[] => copyIn(i, props.account)?.databases ?? []

async function run(work: Promise<string | null>): Promise<void> {
  busy.value = true
  error.value = await work
  busy.value = false
  deleting.value = null
}
</script>

<template>
  <div
    v-for="i in services.view.instances.filter((x) => x.id !== instance.id && databasesOf(x).length)"
    :key="i.id"
    class="space-y-2 rounded-lg border border-default p-3"
  >
    <p>{{ t.copy(placeOf(i), databasesOf(i)) }}</p>
    <div class="flex flex-wrap gap-2">
      <UButton
        color="neutral"
        variant="outline"
        :label="t.use"
        :disabled="busy"
        @click="run(services.useCopy(project.id, instance.id, i.id))"
      />
      <UButton
        color="neutral"
        variant="outline"
        :label="t.delete"
        :disabled="busy"
        @click="deleting = i"
      />
    </div>
  </div>
  <p
    v-if="error"
    class="text-error"
    role="alert"
  >
    {{ error }}
  </p>
  <AppDialog
    v-if="deleting"
    :title="t.deleteTitle(placeOf(deleting))"
    @close="deleting = null"
  >
    <p>{{ t.deleteText(databasesOf(deleting), placeOf(instance)) }}</p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="deleting = null"
      />
      <UButton
        color="error"
        :label="text.services.delete"
        :loading="busy"
        @click="run(errorOf(call('services:delete-copy', project.id, instance.id, deleting.id)))"
      />
    </template>
  </AppDialog>
</template>
