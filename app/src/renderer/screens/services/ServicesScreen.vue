<script setup lang="ts">
// All services on this computer: a list at the left, the selected one at the right.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { bytes } from '@shared/format'
import { instanceTitle, type InstanceView } from '@shared/service'
import AddServiceDialog from '../../components/AddServiceDialog.vue'
import Notice from '../../components/Notice.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import StateIcon from '../../components/StateIcon.vue'
import { useProjectsStore } from '../../stores/projects'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'
import ServiceDetails from './ServiceDetails.vue'

const props = defineProps<{ id?: string }>()
const router = useRouter()
const services = useServicesStore()
const projects = useProjectsStore()
const t = text.services
const adding = ref(false)

const list = computed(() => services.view.instances)
const current = computed(() => list.value.find((i) => i.id === props.id) ?? list.value[0])
const names = (i: InstanceView): string => i.projects.map((id) => projects.byId(id)?.project.name ?? id).join(', ') || t.unused
const show = (id: string): Promise<unknown> => router.replace({ name: 'services', params: { id } })

// The user can edit a config file or make a database in a different program.
const refresh = (): void => void services.refresh()
onMounted(() => {
  refresh()
  window.addEventListener('focus', refresh)
})
onUnmounted(() => window.removeEventListener('focus', refresh))
</script>

<template>
  <ScreenHeader :title="t.title">
    <UButton
      icon="i-lucide-plus"
      :label="t.add"
      @click="adding = true"
    />
  </ScreenHeader>
  <Notice
    v-if="services.view.problems.length"
    class="m-4 mb-0"
  >
    {{ t.problems }}
    <span
      v-for="p in services.view.problems"
      :key="p.file"
      class="block"
    >{{ p.file }}: {{ p.reason }}</span>
  </Notice>
  <div
    v-if="!list.length"
    class="p-6"
  >
    <UEmpty
      variant="naked"
      icon="i-lucide-database"
      :title="t.empty"
      :description="t.emptyHint"
    />
  </div>
  <div
    v-else
    class="flex min-h-0 flex-1"
  >
    <nav
      class="w-72 shrink-0 overflow-y-auto border-r border-default p-3 max-[60rem]:w-52 max-[60rem]:p-2"
      :aria-label="t.title"
    >
      <ul class="space-y-0.5">
        <li
          v-for="i in list"
          :key="i.id"
        >
          <RouterLink
            replace
            :to="{ name: 'services', params: { id: i.id } }"
            class="flex items-center gap-2.5 rounded-md px-2.5 py-2 outline-primary/25 focus-visible:outline-3"
            :class="i === current ? 'bg-elevated' : 'hover:bg-elevated/50'"
            :aria-current="i === current ? 'page' : undefined"
          >
            <StateIcon :state="services.stateOf(i)" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium text-highlighted">{{ instanceTitle(i) }}</span>
              <span
                class="block truncate text-xs text-muted"
                :title="names(i)"
              >{{ names(i) }}</span>
            </span>
            <span
              v-if="i.size"
              class="shrink-0 text-xs text-muted max-[60rem]:hidden"
            >{{ bytes(i.size) }}</span>
          </RouterLink>
        </li>
      </ul>
    </nav>
    <ServiceDetails
      v-if="current"
      :key="current.id"
      :instance="current"
    />
  </div>
  <AddServiceDialog
    v-if="adding"
    :project="null"
    @close="adding = false"
    @added="show"
  />
</template>
