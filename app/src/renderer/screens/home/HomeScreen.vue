<script setup lang="ts">
// All projects.
import { computed, ref } from 'vue'
import type { TableColumn } from '@nuxt/ui'
import type { Project, ProjectView } from '@shared/project'
import AppDialog from '../../components/AppDialog.vue'
import GitBranch from '../../components/GitBranch.vue'
import Notice from '../../components/Notice.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import StateBadge from '../../components/StateBadge.vue'
import { useProjectActions } from '../../composables'
import { useGitStore } from '../../stores/git'
import { useProjectsStore } from '../../stores/projects'
import { useRunsStore } from '../../stores/runs'
import { useNewProjectStore } from '../../stores/new-project'
import { text } from '../../text'
import RemoveDialog from '../project/RemoveDialog.vue'

const projects = useProjectsStore()
const git = useGitStore()
const newProject = useNewProjectStore()
const actions = useProjectActions()
const runs = useRunsStore()
const removing = ref<Project | null>(null)
const stopping = ref(false)
const t = text.home

const columns = computed((): TableColumn<ProjectView>[] => [
  { id: 'state', header: t.columns.state, meta: { class: { th: 'w-px', td: 'w-px' } } },
  { id: 'name', header: t.columns.name },
  { id: 'runsOn', header: t.columns.runsOn },
  // Only for users of Git.
  ...(git.view.states.length ? [{ id: 'branch', header: t.columns.branch, meta: { class: { td: 'max-w-48' } } }] : []),
  { id: 'actions', header: t.actions, meta: { class: { th: 'text-right', td: 'w-px' } } },
])

const isBad = (v: ProjectView): boolean => ['degraded', 'missing'].includes(runs.stateOf(v)) || runs.trouble(v.project.id) !== null
const filters = {
  any: () => true,
  running: (v: ProjectView) => runs.isUp(v.project.id),
  problem: isBad,
  stopped: (v: ProjectView) => runs.stateOf(v) === 'stopped',
}
const filter = ref<keyof typeof filters>('any')
const states = (Object.keys(filters) as (keyof typeof filters)[]).map((value) => ({ value, label: t.stateFilters[value] }))

const rows = computed(() => projects.filtered.filter(filters[filter.value]))
const up = computed(() => projects.list.filter(filters.running).length)
const bad = computed(() => projects.list.filter(isBad).length)
const canStart = computed(() => projects.list.some((v) => runs.stateOf(v) === 'stopped'))

function stopAll(): void {
  stopping.value = false
  void runs.stopAll()
}
</script>

<template>
  <ScreenHeader :title="t.title">
    <template v-if="projects.list.length">
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-play"
        :label="text.run.startAll"
        :disabled="!canStart"
        @click="runs.startAll"
      />
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-square"
        :label="text.run.stopAll"
        :disabled="!up"
        @click="stopping = true"
      />
      <UButton
        icon="i-lucide-plus"
        :label="text.nav.newProject"
        @click="newProject.open('new')"
      />
    </template>
  </ScreenHeader>
  <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-6 max-[60rem]:p-4">
    <Notice v-if="projects.problems.length">
      {{ t.problems }}
      <ul class="mt-1 list-disc pl-5">
        <li
          v-for="p in projects.problems"
          :key="p.file"
        >
          {{ p.reason }}
        </li>
      </ul>
    </Notice>
    <Notice v-if="actions.error.value">
      {{ actions.error.value }}
    </Notice>

    <UEmpty
      v-if="!projects.list.length"
      variant="naked"
      icon="i-lucide-folder-plus"
      :title="t.empty"
      :description="t.emptyHint"
      :actions="[
        { icon: 'i-lucide-plus', label: t.create, onClick: () => newProject.open('new') },
        { icon: 'i-lucide-folder-open', label: t.addExisting, color: 'neutral', variant: 'outline', onClick: () => newProject.open('existing') },
        { icon: 'i-lucide-git-branch', label: t.clone, color: 'neutral', variant: 'outline', onClick: () => newProject.open('git') },
      ]"
    />
    <template v-else>
      <div class="flex flex-wrap items-center gap-3">
        <UInput
          v-model="projects.filter"
          type="search"
          icon="i-lucide-search"
          class="w-64 max-[60rem]:w-56"
          :placeholder="t.filter"
          :aria-label="t.filter"
        />
        <USelect
          v-model="filter"
          class="w-36"
          :items="states"
          :aria-label="t.stateFilter"
        />
        <span class="ml-auto text-xs text-muted">{{ t.count(projects.list.length, up, bad) }}</span>
      </div>
      <UTable
        class="shrink-0 rounded-lg border border-default"
        :data="rows"
        :columns="columns"
        :empty="t.noMatch"
        :get-row-id="(v) => v.project.id"
        :ui="{ thead: 'bg-elevated/50', th: 'px-3 py-2 text-xs', td: 'px-3 py-2' }"
      >
        <template #state-cell="{ row }">
          <StateBadge
            narrow
            :state="runs.stateOf(row.original)"
          />
        </template>
        <template #name-cell="{ row: { original: v } }">
          <RouterLink
            :to="{ name: 'project', params: { id: v.project.id } }"
            class="font-medium text-highlighted hover:underline"
          >
            {{ v.project.name }}
          </RouterLink>
          <span
            v-if="v.project.pinned"
            role="img"
            class="ml-1.5 inline-block align-middle"
            :aria-label="t.pinned"
            :title="t.pinned"
          >
            <UIcon
              name="i-lucide-pin"
              class="block size-3"
            />
          </span>
          <p class="text-xs break-all whitespace-normal text-muted">
            {{ v.project.hostnames[0] }}
          </p>
          <p
            v-if="v.folder_missing || runs.trouble(v.project.id)"
            class="line-clamp-2 text-xs whitespace-normal"
            :class="v.folder_missing ? 'text-error' : 'text-warning'"
            :title="v.folder_missing ? undefined : runs.trouble(v.project.id)!"
          >
            {{ v.folder_missing ? text.project.folderMissing(v.project.root) : runs.trouble(v.project.id) }}
          </p>
        </template>
        <template #runsOn-cell="{ row }">
          {{ text.runsOn(row.original.project) }}
        </template>
        <template #branch-cell="{ row }">
          <GitBranch
            v-if="git.stateOf(row.original.project.id)"
            :state="git.stateOf(row.original.project.id)!"
          />
        </template>
        <template #actions-cell="{ row: { original: v } }">
          <div class="flex justify-end gap-1">
            <template v-if="v.folder_missing">
              <UButton
                color="neutral"
                variant="outline"
                :label="text.project.locate"
                @click="actions.locate(v.project.id)"
              />
              <UTooltip :text="text.project.remove">
                <UButton
                  color="neutral"
                  variant="ghost"
                  icon="i-lucide-trash-2"
                  :aria-label="`${text.common.remove} ${v.project.name}`"
                  @click="removing = v.project"
                />
              </UTooltip>
            </template>
            <template v-else>
              <UTooltip :text="runs.isUp(v.project.id) ? text.run.stop : text.run.start">
                <UButton
                  color="neutral"
                  variant="ghost"
                  :icon="runs.isUp(v.project.id) ? 'i-lucide-square' : 'i-lucide-play'"
                  :disabled="runs.isBusy(v.project.id)"
                  :aria-label="(runs.isUp(v.project.id) ? text.run.stopNamed : text.run.startNamed)(v.project.name)"
                  @click="runs.isUp(v.project.id) ? runs.stop(v.project.id) : runs.start(v.project.id)"
                />
              </UTooltip>
              <UTooltip :text="text.project.open">
                <UButton
                  color="neutral"
                  variant="ghost"
                  icon="i-lucide-external-link"
                  :aria-label="text.project.openNamed(v.project.name)"
                  @click="actions.open(v.project.id)"
                />
              </UTooltip>
            </template>
          </div>
        </template>
      </UTable>
    </template>
  </div>
  <RemoveDialog
    v-if="removing"
    :project="removing"
    @close="removing = null"
  />
  <AppDialog
    v-if="stopping"
    :title="text.run.stopAllTitle"
    @close="stopping = false"
  >
    <p>{{ text.run.stopAllText(up) }}</p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="stopping = false"
      />
      <UButton
        :label="text.run.stopAll"
        @click="stopAll"
      />
    </template>
  </AppDialog>
</template>
