<script setup lang="ts">
// The left side of the window: quick switcher, project list, downloads and global screens.
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useProjectsStore } from '../stores/projects'
import { useIntegrationStore } from '../stores/integration'
import { useServicesStore } from '../stores/services'
import { useRunsStore } from '../stores/runs'
import { useNewProjectStore } from '../stores/new-project'
import { text } from '../text'
import DownloadsBox from './DownloadsBox.vue'
import QuickSwitcher from './QuickSwitcher.vue'
import { GLOBAL_SCREENS } from './screens'
import StateIcon from './StateIcon.vue'

const projects = useProjectsStore()
const newProject = useNewProjectStore()
const runs = useRunsStore()
const integration = useIntegrationStore()
const services = useServicesStore()
const route = useRoute()

/** Each tab of a project has its own address, so the link does not know that its project is open. */
const isOpen = (id: string): boolean => route.name === 'project' && route.params.id === id

const home = computed(() => [{ label: text.nav.allProjects, icon: 'i-lucide-layout-list', to: { name: 'home' }, active: route.name === 'home' }])
const screens = computed(() =>
  GLOBAL_SCREENS.map((s) => ({
    label: s.label,
    icon: s.icon,
    to: { name: s.name },
    active: route.name === s.name,
    ...(s.name === 'system' && integration.problems.length
      ? { badge: { label: String(integration.problems.length), color: 'warning' as const, variant: 'subtle' as const, 'aria-label': text.system.count(integration.problems.length) } }
      : {}),
    ...(s.name === 'services' && services.running
      ? { badge: { label: text.services.count(services.running), color: 'neutral' as const, variant: 'subtle' as const, 'aria-label': text.services.countLabel(services.running) } }
      : {}),
  })),
)
</script>

<template>
  <div class="flex w-60 shrink-0 flex-col gap-2 border-r border-default bg-elevated/40 p-3 max-[60rem]:w-52">
    <header class="flex h-8 items-center justify-between pl-2.5">
      <h1 class="font-semibold text-highlighted">
        {{ text.appName }}
      </h1>
      <UTooltip :text="text.nav.newProject">
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-plus"
          :aria-label="text.nav.newProject"
          @click="newProject.open('new')"
        />
      </UTooltip>
    </header>
    <QuickSwitcher />
    <nav
      class="flex min-h-0 flex-1 flex-col gap-1"
      :aria-label="text.nav.label"
    >
      <UNavigationMenu
        orientation="vertical"
        :items="home"
      />
      <ul
        class="min-h-0 flex-1 overflow-y-auto"
        :aria-label="text.nav.projects"
      >
        <li
          v-for="view in projects.list"
          :key="view.project.id"
          class="group relative"
        >
          <RouterLink
            :to="{ name: 'project', params: { id: view.project.id } }"
            class="flex h-8 items-center gap-2 rounded-md px-2.5 -outline-offset-3 outline-primary/25 focus-visible:outline-3"
            :aria-current="isOpen(view.project.id) ? 'page' : undefined"
            :class="isOpen(view.project.id) ? 'bg-accented/60 font-medium text-highlighted' : 'hover:bg-elevated'"
          >
            <StateIcon :state="runs.stateOf(view)" />
            <span
              class="flex-1 truncate"
              :title="view.project.name"
            >{{ view.project.name }}</span>
            <span
              class="shrink-0 text-xs font-normal text-muted max-[60rem]:hidden"
              :class="{ 'group-hover:invisible group-has-focus-visible:invisible': !view.folder_missing }"
              :title="text.runsOn(view.project)"
            >{{ text.runsOnFirst(view.project) }}</span>
          </RouterLink>
          <!-- Transparent and not invisible, so the keyboard can go to it. -->
          <UButton
            v-if="!view.folder_missing"
            size="xs"
            color="neutral"
            variant="ghost"
            class="absolute top-1 right-1.5 opacity-0 group-hover:opacity-100 group-has-focus-visible:opacity-100"
            :icon="runs.isUp(view.project.id) ? 'i-lucide-square' : 'i-lucide-play'"
            :disabled="runs.isBusy(view.project.id)"
            :aria-label="(runs.isUp(view.project.id) ? text.run.stopNamed : text.run.startNamed)(view.project.name)"
            @click="runs.isUp(view.project.id) ? runs.stop(view.project.id) : runs.start(view.project.id)"
          />
        </li>
      </ul>
      <DownloadsBox />
      <UNavigationMenu
        orientation="vertical"
        class="-mx-3 border-t border-default px-3 pt-2"
        :items="screens"
      />
    </nav>
  </div>
</template>
