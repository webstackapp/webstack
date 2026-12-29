<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppSidebar from './components/AppSidebar.vue'
import Notice from './components/Notice.vue'
import NewProjectDialog from './screens/new-project/NewProjectDialog.vue'
import { useGitStore } from './stores/git'
import { useProjectsStore } from './stores/projects'
import { useIntegrationStore } from './stores/integration'
import { useRunsStore } from './stores/runs'
import { useRuntimesStore } from './stores/runtimes'
import { useServicesStore } from './stores/services'
import { useSettingsStore } from './stores/settings'
import { useSystemStore } from './stores/system'
import { useNewProjectStore } from './stores/new-project'
import { text } from './text'

const git = useGitStore()
const projects = useProjectsStore()
const runtimes = useRuntimesStore()
const services = useServicesStore()
const settings = useSettingsStore()
const system = useSystemStore()
const router = useRouter()
const route = useRoute()
const integration = useIntegrationStore()
const runs = useRunsStore()
const newProject = useNewProjectStore()
const ready = ref(false)
const failed = ref<string | null>(null)

// A folder can move or come back while the app is in the background (PRJ-48).
const refresh = (): void => void projects.load()
// Also while the user looks at the app, but only if a folder is missing.
const missing = computed(() => projects.list.some((v) => v.folder_missing))
watch(missing, (value, _old, onCleanup) => {
  if (!value) return
  let timer: number
  let ended = false
  const next = (): void => void (timer = window.setTimeout(async () => {
    if (document.visibilityState === 'visible') await projects.load().catch(() => undefined)
    if (!ended) next()
  }, 5000))
  onCleanup(() => {
    ended = true
    clearTimeout(timer)
  })
  next()
})
/** A new version of the app that the user did not close yet (UPD-1). */
const update = computed(() => {
  const { app } = runtimes.view
  const { check_updates, update_closed } = settings.settings!.general
  return app && check_updates && update_closed !== app.version && route.name !== 'setup' ? app : null
})
let stop: (() => void) | undefined
let stopOpen: (() => void) | undefined

onMounted(async () => {
  window.addEventListener('focus', refresh)
  stop = window.webstack.on('projects:change', refresh)
  stopOpen = window.webstack.on('app:open', (path) => void router.push(path))
  try {
    await Promise.all([projects.load(), projects.loadVersions(), settings.load(), system.load(), runs.load(), runtimes.load(), services.load(), git.load()])
    if (!settings.settings!.general.setup_done) await router.replace({ name: 'setup' })
    ready.value = true
  } catch (e) {
    failed.value = text.common.unexpected((e as Error).message)
  }
  void system.loadCompanion()
  void integration.load()
})
onUnmounted(() => {
  window.removeEventListener('focus', refresh)
  stop?.()
  stopOpen?.()
})
</script>

<template>
  <!-- A dialog that closes gives the focus back to its button. That must not open the tooltip. -->
  <UApp :tooltip="{ ignoreNonKeyboardFocus: true }">
    <Notice v-if="failed">
      {{ failed }}
    </Notice>
    <div
      v-if="ready"
      class="flex h-full"
    >
      <AppSidebar v-if="route.name !== 'setup'" />
      <main class="flex min-w-0 flex-1 flex-col">
        <!-- No project opens without the router, so each screen shows this. -->
        <Notice
          v-if="runs.router.state === 'failed'"
          class="rounded-none"
        >
          {{ text.router.failed(runs.router.detail ?? '') }}
          <template #actions>
            <UButton
              color="neutral"
              variant="outline"
              :label="text.router.log"
              :to="{ name: 'logs', query: { source: 'router/caddy.log' } }"
            />
            <UButton
              color="neutral"
              variant="outline"
              :label="text.router.retry"
              @click="runs.restartRouter"
            />
          </template>
        </Notice>
        <Notice
          v-if="system.app?.windows_10 && !settings.settings!.general.windows_10_note"
          class="rounded-none"
        >
          {{ text.windows10 }}
          <template #actions>
            <UButton
              color="neutral"
              variant="outline"
              :label="text.common.close"
              @click="settings.update({ general: { windows_10_note: true } })"
            />
          </template>
        </Notice>
        <Notice
          v-if="update"
          info
          class="rounded-none"
        >
          {{ text.update.available(update.version) }}
          <template #actions>
            <UButton
              :label="text.update.download"
              :to="update.page"
              target="_blank"
            />
            <UButton
              color="neutral"
              variant="outline"
              :label="text.common.close"
              @click="settings.update({ general: { update_closed: update.version } })"
            />
          </template>
        </Notice>
        <RouterView />
      </main>
      <NewProjectDialog
        v-if="newProject.source"
        :source="newProject.source"
        @close="newProject.close"
      />
    </div>
  </UApp>
</template>
