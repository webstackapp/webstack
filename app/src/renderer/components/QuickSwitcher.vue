<script setup lang="ts">
// "Go to" (APP-4): opens a project or a screen, or runs an action, from the keyboard.
import { computed, ref } from 'vue'
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router'
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui'
import { defineShortcuts } from '@nuxt/ui/composables'
import { useProjectActions } from '../composables'
import { useProjectsStore } from '../stores/projects'
import { useRunsStore } from '../stores/runs'
import { useNewProjectStore } from '../stores/new-project'
import { text } from '../text'
import { GLOBAL_SCREENS } from './screens'
import { STATE_STYLE } from './state'

const projects = useProjectsStore()
const runs = useRunsStore()
const newProject = useNewProjectStore()
const actions = useProjectActions()
const route = useRoute()
const router = useRouter()
const open = ref(false)

defineShortcuts({ meta_k: { usingInput: true, handler: () => (open.value = !open.value) } })

function item(label: string, icon: string, run: () => unknown, suffix?: string): CommandPaletteItem {
  const onSelect = (): void => {
    open.value = false
    void run()
  }
  return { label, icon, onSelect, ...(suffix ? { suffix } : {}) }
}
const to = (label: string, icon: string, target: RouteLocationRaw, suffix?: string): CommandPaletteItem => item(label, icon, () => router.push(target), suffix)

const groups = computed<CommandPaletteGroup[]>(() => {
  const view = route.name === 'project' ? projects.byId(String(route.params.id)) : undefined
  const id = view?.project.id ?? ''
  const current = view && {
    id: 'project',
    label: view.project.name,
    items: [
      ...(view.folder_missing || runs.isBusy(id)
        ? []
        : runs.isUp(id)
          ? [item(text.run.stop, 'i-lucide-square', () => runs.stop(id)), item(text.run.restart, 'i-lucide-rotate-cw', () => runs.restart(id))]
          : [item(text.run.start, 'i-lucide-play', () => runs.start(id))]),
      item(text.project.open, 'i-lucide-external-link', () => actions.open(id)),
      ...(view.folder_missing
        ? []
        : [
            item(text.project.openEditor, 'i-lucide-square-pen', () => actions.openIn('edit', id)),
            item(text.project.openTerminal, 'i-lucide-square-terminal', () => actions.openIn('terminal', id)),
          ]),
      to(text.project.tabs.logs, 'i-lucide-scroll-text', { name: 'project', params: { id, tab: 'logs' } }),
      to(text.project.tabs.settings, 'i-lucide-sliders-horizontal', { name: 'project', params: { id, tab: 'settings' } }),
    ],
  }
  return [
    ...(current ? [current] : []),
    {
      id: 'projects',
      label: text.nav.projects,
      items: projects.list.map((v) =>
        to(v.project.name, STATE_STYLE[runs.stateOf(v)].icon, { name: 'project', params: { id: v.project.id } }, v.project.hostnames[0]),
      ),
    },
    {
      id: 'app',
      label: text.nav.actions,
      items: [
        item(text.nav.newProject, 'i-lucide-plus', () => newProject.open('new')),
        to(text.nav.allProjects, 'i-lucide-layout-list', { name: 'home' }),
        ...GLOBAL_SCREENS.map((s) => to(s.label, s.icon, { name: s.name })),
        to(text.logs.title, 'i-lucide-scroll-text', { name: 'logs' }),
      ],
    },
  ]
})
</script>

<template>
  <UButton
    color="neutral"
    variant="outline"
    icon="i-lucide-search"
    class="font-normal"
    :label="text.nav.goTo"
    @click="open = true"
  >
    <template #trailing>
      <span class="ml-auto flex gap-0.5">
        <UKbd
          value="meta"
          size="sm"
        />
        <UKbd
          value="K"
          size="sm"
        />
      </span>
    </template>
  </UButton>
  <UModal
    v-model:open="open"
    :title="text.nav.goTo"
    :ui="{ content: 'max-w-xl' }"
  >
    <template #content>
      <!-- When the pointer leaves, the list drops its selected item, and Enter does nothing. The item must stay. -->
      <UCommandPalette
        class="h-[26rem]"
        :groups="groups"
        :placeholder="text.nav.goToHint"
        @pointerleave.capture="$event.stopImmediatePropagation()"
      >
        <template #empty>
          {{ text.nav.goToEmpty }}
        </template>
      </UCommandPalette>
    </template>
  </UModal>
</template>
