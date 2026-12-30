<script setup lang="ts">
// What the user must know or do before the project works. Each problem shows one time.
import { computed, ref } from 'vue'
import { configFileAt, type ConfigFileId } from '@shared/config-file'
import type { VersionChange } from '@shared/detect'
import type { ProjectView } from '@shared/project'
import { isActive, missingBuilds } from '@shared/runtimes'
import { neededPhp } from '@shared/tools'
import { VITE_ORIGIN } from '@shared/vite'
import { call, errorOf } from '../../api'
import AddServiceDialog from '../../components/AddServiceDialog.vue'
import Notice from '../../components/Notice.vue'
import { useIntegrationStore } from '../../stores/integration'
import { useProjectsStore } from '../../stores/projects'
import { useRunsStore } from '../../stores/runs'
import { useRuntimesStore } from '../../stores/runtimes'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'
import InstallDialog from '../runtimes/InstallDialog.vue'

const props = defineProps<{ view: ProjectView; error: string | null }>()
defineEmits<{ locate: [] }>()
const projects = useProjectsStore()
const runs = useRunsStore()
const runtimes = useRuntimesStore()
const services = useServicesStore()
const integration = useIntegrationStore()
const confirming = ref(false)
const addingMailpit = ref(false)
const failed = ref<string | null>(null)
const t = text.project

const project = computed(() => props.view.project)

const missing = computed(() => {
  const p = project.value
  return missingBuilds(runtimes.view.packages, { php: neededPhp(p), node: p.node, commands: p.commands, server: p.server.type, services: services.packagesOf(p) })
})
const downloading = computed(() => missing.value.some((m) => runtimes.downloads.some((d) => d.package === m.package && isActive(d))))
const needs = computed(() => [...new Set(missing.value.flatMap((m) => m.needs))])
const missingNames = computed(() => missing.value.map((m) => m.name))
const unresolved = computed(() => {
  const hosts = integration.system?.hosts
  return (hosts && project.value.hostnames.filter((h) => hosts.missing.includes(h))) || []
})
const trouble = computed(() => runs.trouble(project.value.id))
/** PHP cannot start without this software. */
const needsSystem = computed(() => !!trouble.value && runtimes.view.sysdeps.some((d) => !d.ok))
/** The project can still work, so this is not a state of the project (PROC-9). */
const failedTasks = computed(() =>
  runs.status(project.value.id).commands.flatMap((c) => {
    const task = c.state === 'failed' && project.value.commands.find(({ id, kind }) => id === c.id && kind === 'task')
    return task ? [{ id: c.id, text: [t.taskFailed(task.name, c.detail), c.blocked && t.allowBuildsHint].filter(Boolean).join(' '), blocked: !!c.blocked }] : []
  }),
)
const versions = computed(() => projects.versionChanges.filter((c) => c.project === project.value.id))
const mailBlocked = computed(
  () => !!runs.status(project.value.id).mail_blocked && !project.value.services.some((s) => services.view.instances.some((i) => i.id === s.instance && i.service === 'mailpit')),
)
/** The process gives `WEBSTACK_DEV_URL` only if it has an address. */
const viteHttp = computed(() => projects.viteHttp.includes(project.value.id) && t.viteHttp(project.value.commands.some((c) => c.serves_http?.hostname)))
const slow = computed(() => !!runs.status(project.value.id).slow)
const message = computed(() => failed.value ?? props.error)
const any = computed(() => props.view.folder_missing || missing.value.length || unresolved.value.length || trouble.value || failedTasks.value.length || mailBlocked.value || viteHttp.value || slow.value || versions.value.length || message.value)

/** An old catalog and more software on the system (PLT-4) need a confirmation. */
async function install(confirmed: boolean): Promise<void> {
  if ((runtimes.view.catalog.expired || needs.value.length) && !confirmed) return void (confirming.value = true)
  confirming.value = false
  failed.value = await errorOf(call('runtimes:install-for', project.value.id, confirmed ? { allow_expired: true, sysdeps: true } : {}))
}

/** The file with the config error (WEB-35). The config editor can open only some files. */
const errorFile = computed(() => runs.status(project.value.id).config_error?.file ?? null)
const badFile = computed(() => configFileAt(project.value.id, errorFile.value))
async function showConfig(file: ConfigFileId): Promise<void> {
  failed.value = await errorOf(call('config:edit', project.value.id, file))
}
async function editError(): Promise<void> {
  failed.value = await errorOf(call('projects:edit-error', project.value.id))
}
async function applyVersion({ patch }: VersionChange): Promise<void> {
  failed.value = await projects.update(project.value.id, patch)
}
async function runAgain(task: string, blocked: boolean): Promise<void> {
  failed.value = await errorOf(call(blocked ? 'commands:allow-builds' : 'commands:start', project.value.id, task))
}
async function copyLine(): Promise<void> {
  await navigator.clipboard.writeText(VITE_ORIGIN)
}
const button = { color: 'neutral', variant: 'outline' } as const
</script>

<template>
  <div
    v-if="any"
    class="flex shrink-0 flex-col gap-2 px-6 pt-4 max-[60rem]:px-4"
  >
    <Notice v-if="view.folder_missing">
      {{ t.folderMissing(project.root) }}
      <template #actions>
        <UButton
          v-bind="button"
          :label="t.locate"
          @click="$emit('locate')"
        />
      </template>
    </Notice>
    <!-- Without the folder, the other problems do not matter yet. -->
    <template v-else>
      <Notice v-if="missing.length">
        {{ downloading ? t.downloading(missingNames) : t.missing(missingNames) }}
        <template
          v-if="!downloading"
          #actions
        >
          <UButton
            v-bind="button"
            :label="text.runtimes.install"
            @click="install(false)"
          />
        </template>
      </Notice>
      <Notice v-if="unresolved.length">
        {{ text.system.hosts.missing(unresolved) }}
        <template #actions>
          <UButton
            v-bind="button"
            :label="text.system.open"
            :to="{ name: 'system' }"
          />
        </template>
      </Notice>
      <Notice v-if="slow">
        {{ t.slowStart }}
      </Notice>
      <Notice v-if="trouble">
        {{ trouble }}
        <template
          v-if="errorFile || needsSystem"
          #actions
        >
          <UButton
            v-if="needsSystem"
            v-bind="button"
            :label="text.system.open"
            :to="{ name: 'system' }"
          />
          <UButton
            v-if="badFile"
            v-bind="button"
            :label="t.showError"
            @click="showConfig(badFile)"
          />
          <UButton
            v-if="errorFile"
            v-bind="button"
            :label="t.editError"
            @click="editError"
          />
        </template>
      </Notice>
      <Notice
        v-for="task in failedTasks"
        :key="task.id"
      >
        {{ task.text }}
        <template #actions>
          <UButton
            v-bind="button"
            :label="t.showOutput"
            :to="{ name: 'project', params: { id: project.id, tab: 'processes' }, query: { command: task.id } }"
          />
          <UButton
            v-bind="button"
            :label="task.blocked ? t.allowBuilds : t.runAgain"
            @click="runAgain(task.id, task.blocked)"
          />
        </template>
      </Notice>
      <Notice
        v-for="v in versions"
        :key="v.field"
      >
        {{ t.versionChanged(v) }}
        <template #actions>
          <UButton
            v-bind="button"
            :label="t.applyVersion"
            @click="applyVersion(v)"
          />
          <UButton
            v-bind="button"
            :label="t.ignoreVersion"
            @click="call('versions:ignore', project.id, v.field)"
          />
        </template>
      </Notice>
      <Notice v-if="viteHttp">
        {{ viteHttp }}
        <code class="rounded bg-elevated px-1 select-text">{{ VITE_ORIGIN }}</code>
        <template #actions>
          <UButton
            v-bind="button"
            :label="t.copyLine"
            @click="copyLine"
          />
          <UButton
            v-bind="button"
            :label="text.common.close"
            @click="call('vite-http:dismiss', project.id)"
          />
        </template>
      </Notice>
      <Notice v-if="mailBlocked">
        {{ t.mailBlocked }}
        <template #actions>
          <UButton
            v-bind="button"
            :label="t.addMailpit"
            @click="addingMailpit = true"
          />
          <UButton
            v-bind="button"
            :label="text.common.close"
            @click="call('projects:dismiss-mail', project.id)"
          />
        </template>
      </Notice>
    </template>
    <Notice v-if="message">
      {{ message }}
    </Notice>
    <AddServiceDialog
      v-if="addingMailpit"
      :project="project"
      service="mailpit"
      @close="addingMailpit = false"
    />
    <InstallDialog
      v-if="confirming"
      :name="missingNames.join(', ')"
      :restarts="[]"
      :needs="needs"
      :expired="runtimes.view.catalog.expired"
      @close="confirming = false"
      @confirm="install(true)"
    />
  </div>
</template>
