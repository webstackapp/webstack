<script setup lang="ts">
// What runs for the project, and its addresses.
import { computed, ref } from 'vue'
import type { Project } from '@shared/project'
import { day } from '@shared/format'
import { projectUrl, projectUrls } from '@shared/urls'
import { call, errorOf } from '../../api'
import StateIcon from '../../components/StateIcon.vue'
import { useProjectActions } from '../../composables'
import { useIntegrationStore } from '../../stores/integration'
import { useProjectsStore } from '../../stores/projects'
import { useRunsStore } from '../../stores/runs'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import GitCard from './GitCard.vue'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const runs = useRunsStore()
const system = useSystemStore()
const integration = useIntegrationStore()
const actions = useProjectActions()
const { error } = actions
const copied = ref<string | null>(null)
const t = text.overview

/** The addresses of the site, then those of its processes (PROC-16). */
const urls = computed(() => {
  const { hostnames, commands } = props.project
  return [
    ...projectUrls(props.project, runs.ports).map((url, i) => ({ url, hostname: hostnames[i]!, note: i === 0 && hostnames.length > 1 ? t.main : null })),
    ...commands.flatMap(({ name, serves_http: http }) => (http?.hostname ? [{ url: projectUrl(props.project, http.hostname, runs.ports), hostname: http.hostname, note: name }] : [])),
  ]
})
const stateOf = (ok: boolean): 'running' | 'degraded' => (ok ? 'running' : 'degraded')
// The parts in start order. The router is last (PRJ-31).
const parts = computed(() => {
  const { state, detail } = runs.router
  const { hostnames, hosts_mode, https, id } = props.project
  const missing = integration.system?.hosts.missing.filter((h) => hostnames.includes(h)) ?? []
  const certificate = integration.certificates.get(id)
  return [
    ...(hosts_mode === 'off'
      ? []
      : [{ id: 'hosts', name: text.system.hosts.name, state: stateOf(!missing.length), detail: missing.length ? text.system.hosts.missing(missing) : hostnames.join(', ') }]),
    ...(https === 'off' || !certificate
      ? []
      : [
          {
            id: 'certificate',
            name: text.hostnames.certificate,
            state: stateOf(!certificate.problem),
            detail: certificate.problem ?? text.hostnames.validUntil(day(certificate.not_after!)),
          },
        ]),
    ...runs.status(props.project.id).parts.map((p) => ({ ...p, state: stateOf(p.ok), detail: p.detail ?? text.states[stateOf(p.ok)] })),
    { id: 'router', name: text.router.name, state: state === 'failed' ? ('degraded' as const) : state, detail: detail ?? text.router.states[state] },
  ]
})

/** A process or a service starts alone. For a server, the project starts from the beginning, with a new port if necessary. */
async function startAgain(id: string): Promise<void> {
  const project = props.project.id
  const [, kind, name] = /^(instance|project):([^/]+)\//.exec(id) ?? []
  const command = /\/command:(.+)$/.exec(id)?.[1]
  // Why it does not start is in the status of the part.
  if (kind === 'instance') await errorOf(call('services:start', name!))
  else if (command) await errorOf(call('commands:start', project, command))
  else await runs.start(project)
}

async function copy(url: string): Promise<void> {
  await navigator.clipboard.writeText(url)
  copied.value = url
}
const card = { header: 'px-4 py-2.5 sm:px-4', body: 'p-0 sm:p-0' }
</script>

<template>
  <div class="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] auto-rows-max items-start gap-5 overflow-y-auto p-6 max-[60rem]:grid-cols-1 max-[60rem]:p-4">
    <UCard
      as="section"
      :ui="card"
    >
      <template #header>
        <h3 class="font-semibold text-highlighted">
          {{ t.parts }}
        </h3>
      </template>
      <p
        v-if="runs.status(project.id).state === 'stopped'"
        class="px-4 py-3 text-muted"
      >
        {{ t.notRunning }}
      </p>
      <ul
        v-else
        class="divide-y divide-default"
      >
        <li
          v-for="p in parts"
          :key="p.id"
          class="flex gap-3 px-4 py-2.5"
        >
          <StateIcon
            class="mt-0.5"
            :state="p.state"
          />
          <span class="w-36 shrink-0 font-medium">{{ p.name }}</span>
          <span class="min-w-0 flex-1 break-words whitespace-pre-line text-muted select-text">{{ p.detail }}</span>
          <UButton
            v-if="'ended' in p && p.ended"
            size="xs"
            color="neutral"
            variant="outline"
            class="self-start"
            :label="t.startAgain"
            :aria-label="t.startAgainNamed(p.name)"
            @click="startAgain(p.id)"
          />
        </li>
      </ul>
    </UCard>
    <div class="flex flex-col gap-5">
      <UCard
        as="section"
        :ui="card"
      >
        <template #header>
          <h3 class="font-semibold text-highlighted">
            {{ t.urls }}
          </h3>
        </template>
        <ul class="divide-y divide-default">
          <li
            v-for="{ url, hostname, note } in urls"
            :key="url"
            class="flex items-center gap-2 py-1.5 pr-2 pl-4"
          >
            <UButton
              variant="link"
              class="min-w-0 p-0 text-sm font-normal break-all whitespace-normal"
              :label="url"
              @click="actions.open(project.id, hostname)"
            />
            <span
              v-if="note"
              class="text-xs text-muted"
            >{{ note }}</span>
            <UTooltip :text="copied === url ? t.copied : t.copy(url)">
              <UButton
                class="ml-auto"
                color="neutral"
                variant="ghost"
                :icon="copied === url ? 'i-lucide-check' : 'i-lucide-copy'"
                :aria-label="copied === url ? t.copied : t.copy(url)"
                @click="copy(url)"
              />
            </UTooltip>
          </li>
        </ul>
      </UCard>
      <GitCard :project="project.id" />
      <div class="flex items-center gap-1.5 text-xs text-muted">
        <UIcon
          name="i-lucide-folder"
          class="size-3.5 shrink-0"
          :aria-label="t.folder"
        />
        <span class="min-w-0 flex-1 break-all select-text">{{ project.root }}</span>
        <UButton
          v-if="!projects.byId(project.id)?.folder_missing"
          size="xs"
          color="neutral"
          variant="ghost"
          :label="system.revealText"
          @click="actions.reveal(project.id)"
        />
      </div>
      <p
        v-if="error"
        class="text-error"
        role="alert"
      >
        {{ error }}
      </p>
    </div>
  </div>
</template>
