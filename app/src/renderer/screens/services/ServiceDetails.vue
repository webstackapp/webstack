<script setup lang="ts">
// One service: its state, port, administrator, config and databases (SVC-14 to SVC-18, SVC-22).
import { computed, ref } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { bytes } from '@shared/format'
import { SERVICE_FILES } from '@shared/config-file'
import { ADMIN, instanceTitle, isDatabase, type InstanceView } from '@shared/service'
import { call, errorOf } from '../../api'
import CommitInput from '../../components/CommitInput.vue'
import DatabaseList from '../../components/DatabaseList.vue'
import Notice from '../../components/Notice.vue'
import SettingRow from '../../components/SettingRow.vue'
import StateBadge from '../../components/StateBadge.vue'
import { useCopy, useFieldErrors } from '../../composables'
import { useProjectsStore } from '../../stores/projects'
import { useServicesStore } from '../../stores/services'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import DeleteServiceDialog from './DeleteServiceDialog.vue'

const props = defineProps<{ instance: InstanceView }>()
const services = useServicesStore()
const system = useSystemStore()
const projects = useProjectsStore()
const { save } = useFieldErrors()
const { copied, copy } = useCopy()
const t = text.services
const error = ref<string | null>(null)
const deleting = ref(false)

const id = computed(() => props.instance.id)
const up = computed(() => ['running', 'starting'].includes(props.instance.state))
const admin = computed(() => (isDatabase(props.instance.service) ? ADMIN[props.instance.service] : null))
const owner = computed(() => {
  const { project, service } = props.instance
  if (service === 'mailpit') return null
  return project === null ? t.shared : t.ownOf(projects.byId(project)?.project.name ?? project)
})

async function act(channel: 'services:start' | 'services:stop' | 'services:restart' | 'services:reveal' | 'services:inbox'): Promise<void> {
  error.value = null
  const message = await errorOf(call(channel, id.value))
  // A service that does not start has the reason in its state.
  if (props.instance.state !== 'failed') error.value = message
}
const configFile = computed(() => SERVICE_FILES[props.instance.service])
async function editConfig(): Promise<void> {
  error.value = await errorOf(call('config:edit', id.value, configFile.value!))
}
const menu = computed<DropdownMenuItem[][]>(() => [
  [
    { label: t.restart, icon: 'i-lucide-rotate-cw', disabled: props.instance.state !== 'running', onSelect: () => void act('services:restart') },
    ...(configFile.value ? [{ label: t.editConfig, icon: 'i-lucide-pencil', onSelect: () => void editConfig() }] : []),
    { label: system.revealText, icon: 'i-lucide-folder-open', onSelect: () => void act('services:reveal') },
  ],
  [{ label: t.delete, icon: 'i-lucide-trash-2', color: 'error', onSelect: () => void (deleting.value = true) }],
])
</script>

<template>
  <div class="min-w-0 flex-1 overflow-y-auto px-6 py-4 max-[60rem]:px-4">
    <div class="flex max-w-3xl flex-col gap-4">
      <header class="flex flex-wrap items-center gap-2">
        <h3 class="font-semibold text-highlighted">
          {{ instanceTitle(instance) }}
        </h3>
        <StateBadge :state="services.stateOf(instance)" />
        <UBadge
          v-if="owner"
          class="max-w-full"
          color="neutral"
          variant="outline"
          :label="owner"
          :title="owner"
        />
        <span class="flex-1" />
        <UButton
          color="neutral"
          variant="outline"
          :icon="up ? 'i-lucide-square' : 'i-lucide-play'"
          :label="up ? t.stop : t.start"
          :disabled="instance.state === 'stopping' || !instance.version"
          @click="act(up ? 'services:stop' : 'services:start')"
        />
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-scroll-text"
          :label="t.log"
          :to="{ name: 'logs', query: { source: `instances/${id}/server.log` } }"
        />
        <UDropdownMenu
          :items="menu"
          :content="{ align: 'end' }"
        >
          <UButton
            color="neutral"
            variant="ghost"
            icon="i-lucide-ellipsis"
            :aria-label="text.common.more"
          />
        </UDropdownMenu>
      </header>
      <Notice v-if="!instance.version">
        {{ t.notInstalled }}
        <template #actions>
          <UButton
            color="neutral"
            variant="outline"
            :label="text.nav.runtimes"
            :to="{ name: 'runtimes', query: { tab: 'services' } }"
          />
        </template>
      </Notice>
      <Notice v-else-if="instance.detail && instance.state !== 'stopping'">
        {{ instance.detail }}
      </Notice>
      <Notice v-if="instance.restart">
        {{ t.restartNeeded }}
        <template #actions>
          <UButton
            color="neutral"
            variant="outline"
            :label="t.restart"
            @click="act('services:restart')"
          />
        </template>
      </Notice>
      <p
        v-if="error"
        class="text-error"
        role="alert"
      >
        {{ error }}
      </p>
      <div class="divide-y divide-default">
        <SettingRow
          name="port"
          :label="t.port"
          :hint="instance.web_port === null ? t.portHint : t.mailPortHint(instance.web_port)"
        >
          <CommitInput
            type="number"
            :value="instance.port"
            @commit="save('port', errorOf(call('services:set-port', id, Number($event))))"
          />
        </SettingRow>
        <SettingRow
          v-if="admin && instance.admin_password"
          :label="t.admin"
          :hint="t.adminHint(admin)"
        >
          <UButton
            color="neutral"
            variant="outline"
            :icon="copied === 'admin' ? 'i-lucide-check' : 'i-lucide-copy'"
            :label="copied === 'admin' ? t.copied : t.copyPassword"
            @click="copy('admin', instance.admin_password)"
          />
        </SettingRow>
        <SettingRow
          name="pinned"
          :label="t.pinned"
          :hint="t.pinnedHint"
        >
          <USwitch
            :model-value="instance.pinned"
            @update:model-value="save('pinned', errorOf(call('services:pin', id, $event)))"
          />
        </SettingRow>
        <SettingRow
          v-if="instance.version"
          :label="t.version"
        >
          <span class="text-muted select-text">{{ instance.version }}</span>
        </SettingRow>
        <SettingRow
          v-if="instance.size"
          :label="t.size"
        >
          <span class="text-muted">{{ bytes(instance.size) }}</span>
        </SettingRow>
        <SettingRow
          v-if="instance.service === 'mailpit'"
          :label="t.openInbox"
        >
          <UButton
            color="neutral"
            variant="outline"
            icon="i-lucide-inbox"
            :label="t.openInbox"
            :disabled="instance.state !== 'running'"
            @click="act('services:inbox')"
          />
        </SettingRow>
      </div>
      <section v-if="isDatabase(instance.service)">
        <h4 class="mb-2 font-semibold text-highlighted">
          {{ t.databases }}
        </h4>
        <DatabaseList
          owners
          :instance="instance"
          :databases="instance.databases"
        />
      </section>
    </div>
    <DeleteServiceDialog
      v-if="deleting"
      :instance="instance"
      @close="deleting = false"
    />
  </div>
</template>
