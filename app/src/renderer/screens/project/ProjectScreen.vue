<script setup lang="ts">
// The project screen: header, tabs and problems. The route has the tab and the section.
import { computed, nextTick, ref, useTemplateRef, watch, type ComponentPublicInstance } from 'vue'
import { useRouter } from 'vue-router'
import type { DropdownMenuItem } from '@nuxt/ui'
import LogViewer from '../../components/LogViewer.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import SectionList from '../../components/SectionList.vue'
import StateBadge from '../../components/StateBadge.vue'
import { useProjectActions } from '../../composables'
import { useProjectsStore } from '../../stores/projects'
import { useRunsStore } from '../../stores/runs'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import DifferencesDialog from './DifferencesDialog.vue'
import DuplicateDialog from './DuplicateDialog.vue'
import ProjectNotices from './ProjectNotices.vue'
import RemoveDialog from './RemoveDialog.vue'
import RenameDialog from './RenameDialog.vue'
import { SECTIONS, TABS } from './tabs'

const props = defineProps<{ id: string; tab?: string; section?: string }>()
const router = useRouter()
const projects = useProjectsStore()
const runs = useRunsStore()
const system = useSystemStore()
const actions = useProjectActions()
const { error } = actions
const t = text.project

const view = computed(() => projects.byId(props.id))
const up = computed(() => runs.isUp(props.id))
watch(
  () => props.id,
  () => (error.value = null),
)

const current = computed(() => TABS.find((x) => x.value === props.tab) ?? TABS[0]!)
const tabs = TABS.map(({ value, label, icon }) => ({ value, label, icon }))
const section = computed(() => SECTIONS.find((s) => s.id === props.section) ?? SECTIONS[0]!)
const sections = computed(() =>
  SECTIONS.map(({ id, label, icon, note }) => ({
    id,
    label,
    icon,
    ...(note && view.value ? { note: note(view.value.project) } : {}),
    to: { name: 'project', params: { id: props.id, tab: 'settings', section: id } },
  })),
)
const show = (tab: string | number): Promise<unknown> => router.replace({ name: 'project', params: { id: props.id, tab: String(tab) } })

async function set(patch: { pinned: boolean } | { autostart: boolean }): Promise<void> {
  error.value = await projects.update(props.id, patch)
}

const dialog = ref<'rename' | 'duplicate' | 'remove' | 'differences' | null>(null)
const more = useTemplateRef<ComponentPublicInstance>('more')
/** The dialog came from the menu, so the focus goes back to the button of the menu. */
async function closeDialog(): Promise<void> {
  dialog.value = null
  await nextTick()
  ;(more.value?.$el as HTMLElement | undefined)?.focus()
}
/** The menu gives the focus to its button when it closes, but an open dialog must keep it. */
const menuContent = {
  align: 'end' as const,
  onCloseAutoFocus: (e: Event): void => {
    if (dialog.value) e.preventDefault()
  },
}

const menu = computed<DropdownMenuItem[][]>(() => {
  if (!view.value) return []
  const { project, folder_missing } = view.value
  return [
    [
      { label: t.openEditor, icon: 'i-lucide-square-pen', disabled: folder_missing, onSelect: () => void actions.openIn('edit', project.id) },
      { label: t.openGitClient, icon: 'i-lucide-git-branch', disabled: folder_missing, onSelect: () => void actions.openIn('git-client', project.id) },
      { label: t.openTerminal, icon: 'i-lucide-square-terminal', disabled: folder_missing, onSelect: () => void actions.openIn('terminal', project.id) },
      { label: system.revealText, icon: 'i-lucide-folder-open', disabled: folder_missing, onSelect: () => void actions.reveal(project.id) },
    ],
    [
      { label: t.rename, icon: 'i-lucide-pencil', onSelect: () => void (dialog.value = 'rename') },
      { label: t.duplicate, icon: 'i-lucide-copy-plus', onSelect: () => void (dialog.value = 'duplicate') },
      { label: project.pinned ? t.unpin : t.pin, icon: project.pinned ? 'i-lucide-pin-off' : 'i-lucide-pin', onSelect: () => void set({ pinned: !project.pinned }) },
      { label: project.autostart ? t.autostartOff : t.autostartOn, icon: 'i-lucide-power', onSelect: () => void set({ autostart: !project.autostart }) },
    ],
    [{ label: t.detectAgain, icon: 'i-lucide-folder-search', disabled: folder_missing, onSelect: () => void (dialog.value = 'differences') }],
    [{ label: t.remove, icon: 'i-lucide-trash-2', color: 'error', onSelect: () => void (dialog.value = 'remove') }],
  ]
})
const addresses = computed<DropdownMenuItem[]>(() =>
  (view.value?.project.hostnames ?? []).map((h) => ({ label: h, icon: 'i-lucide-globe', onSelect: () => void actions.open(props.id, h) })),
)
</script>

<template>
  <p
    v-if="!view"
    class="p-6"
  >
    {{ t.notFound }}
  </p>
  <template v-else>
    <ScreenHeader :title="view.project.name">
      <template #state>
        <StateBadge
          data-testid="state"
          :state="runs.stateOf(view)"
        />
        <span
          v-if="runs.status(id).applying"
          class="truncate text-xs text-muted"
        >{{ t.applying }}</span>
      </template>
      <template v-if="!view.folder_missing">
        <UButton
          color="neutral"
          variant="outline"
          :icon="up ? 'i-lucide-square' : 'i-lucide-play'"
          :label="up ? text.run.stop : text.run.start"
          :disabled="runs.isBusy(id)"
          @click="up ? runs.stop(id) : runs.start(id)"
        />
        <UButton
          v-if="up"
          color="neutral"
          variant="outline"
          icon="i-lucide-rotate-cw"
          :label="text.run.restart"
          :aria-label="text.run.restart"
          :ui="{ label: 'max-[60rem]:hidden' }"
          @click="runs.restart(id)"
        />
        <UFieldGroup>
          <UButton
            icon="i-lucide-external-link"
            :label="t.open"
            @click="actions.open(id)"
          />
          <UDropdownMenu
            v-if="addresses.length > 1"
            :items="addresses"
            :content="{ align: 'end' }"
          >
            <UButton
              icon="i-lucide-chevron-down"
              :aria-label="t.openOther"
            />
          </UDropdownMenu>
        </UFieldGroup>
      </template>
      <UDropdownMenu
        :items="menu"
        :content="menuContent"
      >
        <UButton
          ref="more"
          color="neutral"
          variant="ghost"
          icon="i-lucide-ellipsis"
          :aria-label="text.common.more"
        />
      </UDropdownMenu>
    </ScreenHeader>
    <div class="shrink-0 border-b border-default px-4 max-[60rem]:px-2">
      <UTabs
        variant="link"
        :items="tabs"
        :content="false"
        :model-value="current.value"
        :ui="{ list: 'border-0' }"
        @update:model-value="show"
      />
    </div>
    <ProjectNotices
      :view="view"
      :error="error"
      @locate="actions.locate(id)"
    />

    <!-- The key makes new fields for each project, so no draft or error stays. -->
    <LogViewer
      v-if="current.value === 'logs'"
      :key="id"
      :project="id"
    />
    <SectionList
      v-else-if="current.value === 'settings'"
      :label="t.sectionsLabel"
      :items="sections"
      :current="section.id"
    >
      <component
        :is="section.component"
        :key="id"
        :project="view.project"
      />
    </SectionList>
    <component
      :is="current.component"
      v-else
      :key="id"
      :project="view.project"
    />

    <RenameDialog
      v-if="dialog === 'rename'"
      :project="view.project"
      @close="closeDialog"
    />
    <DuplicateDialog
      v-if="dialog === 'duplicate'"
      :project="view.project"
      @close="closeDialog"
      @done="dialog = null"
    />
    <DifferencesDialog
      v-if="dialog === 'differences'"
      :project="view.project"
      @close="closeDialog"
    />
    <RemoveDialog
      v-if="dialog === 'remove'"
      :project="view.project"
      @close="closeDialog"
    />
  </template>
</template>
