<script setup lang="ts">
// The services of a project and how to connect to them (SVC-20 to SVC-24, SVC-33, SVC-41, SVC-50).
import { computed, ref } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Project } from '@shared/project'
import { connection, instanceTitle, isDatabase, loginProblem, type InstanceView } from '@shared/service'
import { call, errorOf } from '../../api'
import AddServiceDialog from '../../components/AddServiceDialog.vue'
import ConnectionDetails from '../../components/ConnectionDetails.vue'
import DatabaseList from '../../components/DatabaseList.vue'
import StateBadge from '../../components/StateBadge.vue'
import { useProjectsStore } from '../../stores/projects'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'
import CopyNotice from './CopyNotice.vue'
import LeaveDialog from './LeaveDialog.vue'

const props = defineProps<{ project: Project }>()
const services = useServicesStore()
const projects = useProjectsStore()
const t = text.services
const adding = ref(false)
const moving = ref<InstanceView | null>(null)
const leaving = ref<{ id: string; name: string } | null>(null)
const error = ref<string | null>(null)
/** The new database of each instance, and why Webstack did not make it. */
const names = ref<Record<string, string>>({})
const nameErrors = ref<Record<string, string | null>>({})

const items = computed(() =>
  props.project.services.map(({ instance: id, account }) => {
    const i = services.byId(id)
    if (!i) return { id, name: id, instance: null }
    return {
      id,
      name: instanceTitle(i),
      instance: i,
      account,
      connection: connection(i, account),
      databases: (account?.databases ?? []).map((name) => ({ name, project: props.project.id })),
      note: noteOf(i),
      move: services.moves[`${props.project.id}/${id}`] ?? null,
      problem: loginProblem(props.project, i.service, i.line) ?? (i.state === 'failed' ? i.detail : null),
    }
  }),
)
function noteOf(i: InstanceView): string | null {
  if (i.project !== null) return t.own
  const others = i.projects.filter((id) => id !== props.project.id).map((id) => projects.byId(id)?.project.name ?? id)
  return others.length ? t.alsoUsedBy(others) : null
}
const menu = (id: string, name: string, databases: number): DropdownMenuItem[][] => [
  ...(services.byId(id) ? [[{ label: t.manage, icon: 'i-lucide-database', to: { name: 'services', params: { id } } }]] : []),
  ...(databases ? [[{ label: t.move.action, icon: 'i-lucide-folder-sync', onSelect: () => void (moving.value = services.byId(id) ?? null) }]] : []),
  [{ label: t.remove, icon: 'i-lucide-trash-2', color: 'error', onSelect: () => void (leaving.value = { id, name }) }],
]
async function addDatabase(id: string): Promise<void> {
  const name = (names.value[id] ?? '').trim()
  if (!name) return
  services.results[id] = null
  const problem = await errorOf(call('services:add-database', props.project.id, id, name))
  nameErrors.value[id] = problem
  if (problem === null) names.value[id] = ''
}
/** A kept database has its own user, so the project cannot get it as one more database. */
const isKept = (i: InstanceView): boolean => i.kept.some((k) => k.databases.includes((names.value[i.id] ?? '').trim()))
async function openInbox(id: string): Promise<void> {
  error.value = await errorOf(call('services:inbox', id))
}
</script>

<template>
  <div class="min-h-0 flex-1 overflow-y-auto p-6 max-[60rem]:p-4">
    <div class="flex max-w-4xl flex-col gap-4">
      <UEmpty
        v-if="!project.services.length"
        variant="naked"
        icon="i-lucide-database"
        :title="t.projectEmpty"
        :description="t.projectEmptyHint"
        :actions="[{ label: t.add, icon: 'i-lucide-plus', onClick: () => void (adding = true) }]"
      />
      <div
        v-else
        class="flex items-center justify-between"
      >
        <p class="text-muted">
          {{ t.projectHint }}
        </p>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-plus"
          :label="t.add"
          @click="adding = true"
        />
      </div>
      <p
        v-if="error"
        class="text-error"
        role="alert"
      >
        {{ error }}
      </p>
      <UCard
        v-for="s in items"
        :key="s.id"
        as="section"
        :aria-label="s.name"
        :ui="{ body: 'flex flex-col gap-3 p-4 sm:p-4' }"
      >
        <header class="flex flex-wrap items-center gap-2">
          <UIcon
            class="size-5 shrink-0 text-muted"
            :name="s.instance ? t.icons[s.instance.service] : 'i-lucide-circle-help'"
          />
          <h3 class="font-semibold text-highlighted">
            {{ s.name }}
          </h3>
          <StateBadge
            v-if="s.instance"
            :state="services.stateOf(s.instance)"
          />
          <UBadge
            v-if="s.note"
            color="neutral"
            variant="outline"
            :label="s.note"
          />
          <span class="flex-1" />
          <UDropdownMenu
            :items="menu(s.id, s.name, s.databases?.length ?? 0)"
            :content="{ align: 'end' }"
          >
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-lucide-ellipsis"
              :aria-label="t.moreNamed(s.name)"
              :disabled="!!s.move"
            />
          </UDropdownMenu>
        </header>
        <p v-if="!s.instance">
          {{ t.missing }}
        </p>
        <template v-else>
          <p
            v-if="s.move"
            role="status"
          >
            {{ t.move.moving(s.move) }}
          </p>
          <p
            v-if="s.problem"
            class="text-warning"
            role="status"
          >
            {{ s.problem }}
          </p>
          <p
            v-else-if="s.instance.service === 'mailpit'"
            class="text-muted"
          >
            {{ t.mailHint }}
          </p>
          <p
            v-else-if="s.instance.service === 'redis' && s.instance.project === null"
            class="text-muted"
          >
            {{ t.redisShared }}
          </p>
          <ConnectionDetails
            :connection="s.connection!"
            :socket="s.instance.socket"
          >
            <UButton
              v-if="s.instance.service === 'mailpit'"
              color="neutral"
              variant="outline"
              icon="i-lucide-inbox"
              :label="t.openInbox"
              :disabled="s.instance.state !== 'running'"
              @click="openInbox(s.id)"
            />
          </ConnectionDetails>
          <DatabaseList
            v-if="isDatabase(s.instance.service)"
            :instance="s.instance"
            :databases="s.databases!"
            :project="project.id"
          >
            <template #add>
              <form
                class="flex items-start gap-2"
                @submit.prevent="addDatabase(s.id)"
              >
                <UFormField
                  class="flex-1"
                  :error="isKept(s.instance) ? t.keptName : (nameErrors[s.id] ?? undefined)"
                >
                  <UInput
                    v-model="names[s.id]"
                    class="w-full"
                    spellcheck="false"
                    autocomplete="off"
                    :placeholder="t.databaseExample"
                    :aria-label="t.databaseName"
                    @update:model-value="nameErrors[s.id] = null"
                  />
                </UFormField>
                <UButton
                  type="submit"
                  color="neutral"
                  variant="outline"
                  :label="t.addDatabase"
                />
              </form>
            </template>
          </DatabaseList>
          <CopyNotice
            v-if="s.account && !s.move"
            :project="project"
            :instance="s.instance"
            :account="s.account"
          />
        </template>
      </UCard>
    </div>
    <AddServiceDialog
      v-if="adding"
      :project="project"
      @close="adding = false"
    />
    <AddServiceDialog
      v-if="moving"
      :project="project"
      :move="moving"
      @close="moving = null"
    />
    <LeaveDialog
      v-if="leaving"
      :project="project"
      :instance="leaving.id"
      :name="leaving.name"
      @close="leaving = null"
    />
  </div>
</template>
