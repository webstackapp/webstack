<script setup lang="ts">
// The variables of the project (PROC-14), and those of the app (PROC-12).
import { computed } from 'vue'
import type { EnvList as Env, Project } from '@shared/project'
import { projectUrl, projectUrls } from '@shared/urls'
import EnvList from '../../../components/EnvList.vue'
import SettingList from '../../../components/SettingList.vue'
import { useFieldErrors } from '../../../composables'
import { useIntegrationStore } from '../../../stores/integration'
import { useProjectsStore } from '../../../stores/projects'
import { useRunsStore } from '../../../stores/runs'
import { text } from '../../../text'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const runs = useRunsStore()
const integration = useIntegrationStore()
const { save } = useFieldErrors()
const t = text.env

const set = (env: Env): Promise<boolean> => save('env', projects.update(props.project.id, { env }))
const own = computed(() => [
  { name: 'WEBSTACK_URL', value: projectUrls(props.project, runs.ports)[0]!.replace(/\/$/, '') },
  { name: 'WEBSTACK_HOSTNAME', value: props.project.hostnames[0]! },
  { name: 'WEBSTACK_PROJECT_ID', value: props.project.id },
  ...(integration.trust?.node_ca ? [{ name: 'NODE_EXTRA_CA_CERTS', value: integration.trust.node_ca }] : []),
  ...props.project.commands.flatMap(({ name, serves_http: http }) => [
    ...(http ? [{ name: t.variableOf('PORT', name), value: String(http.port) }] : []),
    ...(http?.hostname ? [{ name: t.variableOf('WEBSTACK_DEV_URL', name), value: projectUrl(props.project, http.hostname, runs.ports).replace(/\/$/, '') }] : []),
  ]),
])
</script>

<template>
  <EnvList
    name="env"
    :label="t.title"
    :hint="t.hint"
    :list="project.env"
    :save="set"
  />
  <SettingList
    name="own"
    :label="t.app"
    :hint="t.appHint"
  >
    <li
      v-for="v in own"
      :key="v.name"
      class="flex gap-3 px-3 py-2 font-mono text-xs select-text"
    >
      <span class="w-48 shrink-0 break-words max-[60rem]:w-36">{{ v.name }}</span>
      <span class="min-w-0 flex-1 break-all text-muted">{{ v.value }}</span>
    </li>
  </SettingList>
</template>
