<script setup lang="ts">
// Web server settings (WEB-40). Each field saves when it changes (WEB-41).
import { computed, reactive, ref } from 'vue'
import { pathInside } from '@shared/paths'
import { defaultWorkers, proxyCommand, WEB_DEFAULTS, type Project, type WebSettings } from '@shared/project'
import { call } from '../../../api'
import CommitInput from '../../../components/CommitInput.vue'
import Notice from '../../../components/Notice.vue'
import SettingList from '../../../components/SettingList.vue'
import SettingRow from '../../../components/SettingRow.vue'
import { useFieldErrors } from '../../../composables'
import { useProjectsStore } from '../../../stores/projects'
import { useSystemStore } from '../../../stores/system'
import { text } from '../../../text'
import CommandDialog from '../CommandDialog.vue'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const system = useSystemStore()
const { errors, save } = useFieldErrors()
const t = text.web

const web = computed(() => props.project.web)
const manual = computed(() => props.project.server.manual)
const set = (patch: Partial<WebSettings>): Promise<boolean> =>
  save(Object.keys(patch)[0]!, projects.update(props.project.id, { web: patch }))

/** The help and the directive of a setting, for the server of the project. */
const about = (name: keyof typeof t.hints): { hint: string; code: string } => ({ hint: t.hints[name].does, code: t.hints[name][props.project.server.type] })

/** The mark of a value that is not the default. */
function changed<K extends 'index' | 'max_upload_mb' | 'timeout_s' | 'error_log_level' | (typeof switches)[number]['key']>(key: K, show: (value: WebSettings[K]) => string): string | undefined {
  return JSON.stringify(web.value[key]) === JSON.stringify(WEB_DEFAULTS[key]) ? undefined : show(WEB_DEFAULTS[key])
}
const reset = (key: keyof WebSettings): Promise<boolean> => set({ [key]: WEB_DEFAULTS[key] })

const options = <K extends string>(labels: Record<K, string>): { value: K; label: string }[] =>
  (Object.entries(labels) as [K, string][]).map(([value, label]) => ({ value, label }))
const servers = options(text.server)
const urlHandling = options(t.urlHandlingOptions)
const levels = options(t.levels)
const statuses = ([301, 302, 307, 308] as const).map((value) => ({ value, label: String(value) }))
const switches = [
  { key: 'compression', hint: 'compression', label: t.compression },
  { key: 'directory_listing', hint: 'directoryListing', label: t.directoryListing },
  { key: 'cors', hint: 'cors', label: t.cors },
  { key: 'access_log', hint: 'accessLog', label: t.accessLog },
] as const
const modes = options(t.modes)
/** The processes that can answer requests (PROC-10). */
const processes = computed(() => props.project.commands.filter((c) => c.serves_http))
const processItems = computed(() => processes.value.map((c) => ({ value: c.id, label: `${c.name} (${c.cmd})` })))
const process = computed(() => proxyCommand(props.project))
const isProxy = computed(() => props.project.mode === 'proxy')
const adding = ref(false)

async function setMode(mode: Project['mode']): Promise<unknown> {
  // This mode needs a process, so the user makes one first.
  if (mode === 'proxy' && !processes.value.length) return void (adding.value = true)
  const php = { line: system.defaults.php, workers: defaultWorkers(system.app!.platform) }
  return save('mode', projects.update(props.project.id, { mode, ...(mode === 'php' && !props.project.php ? { php } : {}) }))
}

async function browse(): Promise<void> {
  const folder = await call('dialog:folder', text.folders.documentRoot, props.project.root)
  if (!folder) return
  const inside = pathInside(props.project.root, folder)
  if (inside === null) errors.document_root = t.notInside
  else await set({ document_root: inside })
}

const header = reactive({ name: '', value: '' })
async function addHeader(): Promise<void> {
  if (await set({ headers: [...web.value.headers, { ...header }] })) Object.assign(header, { name: '', value: '' })
}
const redirect = reactive({ from: '', to: '', status: 302 as (typeof statuses)[number]['value'] })
async function addRedirect(): Promise<void> {
  const { from, to, status } = redirect
  if (await set({ redirects: [...web.value.redirects, { from: from.trim(), to: to.trim(), status }] })) Object.assign(redirect, { from: '', to: '' })
}

const PORT = '*port'
const route = reactive({ path: '', target: PORT, port: '' })
const targets = computed(() => [...processes.value.map((c) => ({ value: c.id, label: c.name })), { value: PORT, label: t.routeToPort }])
/** A process can be gone. */
const target = computed(() => (targets.value.some((x) => x.value === route.target) ? route.target : PORT))
async function addRoute(): Promise<void> {
  const to = target.value === PORT ? { port: Number(route.port) } : { command: target.value }
  if (await set({ proxy_routes: [...web.value.proxy_routes, { path: route.path.trim(), ...to }] })) Object.assign(route, { path: '', port: '' })
}
const targetName = ({ port, command }: WebSettings['proxy_routes'][number]): string =>
  props.project.commands.find((c) => c.id === command)?.name ?? `${t.routePort} ${port}`

const without = <T,>(list: readonly T[], index: number): T[] => list.filter((_, i) => i !== index)
const onOff = (value: boolean): string => (value ? text.common.on : text.common.off)
</script>

<template>
  <Notice
    v-if="manual"
    class="mb-2"
  >
    {{ text.config.manual }}
    <template #actions>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.project.sections.files"
        :to="{ name: 'project', params: { id: project.id, tab: 'settings', section: 'files' } }"
      />
    </template>
  </Notice>
  <fieldset
    :disabled="manual"
    class="min-w-0 divide-y divide-default"
    :class="{ 'opacity-60': manual }"
  >
    <SettingRow
      name="mode"
      :label="t.mode"
      :hint="t.modeHint"
    >
      <USelect
        class="w-full"
        :model-value="project.mode"
        :items="modes"
        @update:model-value="setMode"
      />
    </SettingRow>
    <SettingRow
      v-if="isProxy"
      name="proxy_command"
      :label="t.process"
      :hint="process?.serves_http ? t.processHint(process.serves_http.port, process.autostart) : undefined"
    >
      <USelect
        v-if="processes.length"
        class="w-full"
        :model-value="project.proxy_command ?? undefined"
        :items="processItems"
        @update:model-value="save('proxy_command', projects.update(project.id, { proxy_command: $event }))"
      />
      <UButton
        v-else
        color="neutral"
        variant="outline"
        icon="i-lucide-plus"
        :label="text.processes.add.process"
        @click="adding = true"
      />
    </SettingRow>
    <SettingList
      name="proxy_routes"
      :label="t.routes"
      v-bind="about('routes')"
    >
      <li
        v-for="(r, i) in web.proxy_routes"
        :key="r.path"
        class="flex items-center gap-2 py-1 pr-1.5 pl-3"
      >
        <span class="min-w-0 flex-1 break-all select-text">{{ t.routeTo(r.path, targetName(r)) }}</span>
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-trash-2"
          :aria-label="`${text.common.remove} ${r.path}`"
          @click="set({ proxy_routes: without(web.proxy_routes, i) })"
        />
      </li>
      <template #add>
        <form
          class="flex flex-wrap gap-2"
          @submit.prevent="addRoute"
        >
          <UInput
            v-model="route.path"
            class="min-w-32 flex-1"
            :placeholder="t.routePath"
            :aria-label="t.routePath"
          />
          <USelect
            class="w-40"
            :model-value="target"
            :items="targets"
            :aria-label="t.routeTarget"
            @update:model-value="route.target = $event"
          />
          <UInput
            v-if="target === PORT"
            v-model="route.port"
            type="number"
            class="w-24"
            :placeholder="t.routePort"
            :aria-label="t.routePort"
          />
          <UButton
            type="submit"
            color="neutral"
            variant="outline"
            :label="text.common.add"
            :disabled="!route.path.trim() || (target === PORT && !route.port)"
          />
        </form>
      </template>
    </SettingList>
    <SettingRow
      name="server"
      :label="t.server"
    >
      <URadioGroup
        orientation="horizontal"
        :aria-label="t.server"
        :model-value="project.server.type"
        :items="servers"
        @update:model-value="save('server', projects.update(project.id, { server: { type: $event } }))"
      />
    </SettingRow>
    <SettingRow
      v-if="!isProxy"
      name="document_root"
      :label="t.documentRoot"
      v-bind="about('documentRoot')"
    >
      <UFieldGroup class="w-full">
        <CommitInput
          :value="web.document_root"
          :placeholder="t.documentRootPlaceholder"
          @commit="set({ document_root: $event.trim() })"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.browse"
          @click="browse"
        />
      </UFieldGroup>
    </SettingRow>
    <SettingRow
      v-if="!isProxy"
      name="url_handling"
      :label="t.urlHandling"
      v-bind="about('urlHandling')"
    >
      <USelect
        class="w-full"
        :model-value="web.url_handling"
        :items="urlHandling"
        @update:model-value="set({ url_handling: $event })"
      />
    </SettingRow>
    <SettingRow
      v-if="!isProxy"
      name="index"
      :label="t.index"
      v-bind="about('index')"
      :changed="changed('index', (v) => v.join(' '))"
      @reset="reset('index')"
    >
      <CommitInput
        :value="web.index.join(' ')"
        @commit="set({ index: $event.split(/\s+/).filter(Boolean) })"
      />
    </SettingRow>
    <SettingRow
      name="max_upload_mb"
      :label="t.maxUpload"
      v-bind="about('maxUpload')"
      :changed="changed('max_upload_mb', (v) => `${v} ${text.common.megabytes}`)"
      @reset="reset('max_upload_mb')"
    >
      <CommitInput
        type="number"
        :unit="text.common.megabytes"
        :value="web.max_upload_mb"
        @commit="set({ max_upload_mb: Number($event) })"
      />
    </SettingRow>
    <SettingRow
      name="timeout_s"
      :label="t.timeout"
      v-bind="about('timeout')"
      :changed="changed('timeout_s', (v) => `${v} ${text.common.seconds}`)"
      @reset="reset('timeout_s')"
    >
      <CommitInput
        type="number"
        :unit="text.common.seconds"
        :value="web.timeout_s"
        @commit="set({ timeout_s: Number($event) })"
      />
    </SettingRow>
    <SettingRow
      v-for="s in switches.filter((x) => !isProxy || x.key !== 'directory_listing')"
      :key="s.key"
      :name="s.key"
      :label="s.label"
      v-bind="about(s.hint)"
      :changed="changed(s.key, onOff)"
      @reset="reset(s.key)"
    >
      <USwitch
        :model-value="web[s.key]"
        @update:model-value="set({ [s.key]: $event })"
      />
    </SettingRow>
    <SettingRow
      name="error_log_level"
      :label="t.errorLogLevel"
      v-bind="about('errorLogLevel')"
      :changed="changed('error_log_level', (v) => t.levels[v])"
      @reset="reset('error_log_level')"
    >
      <USelect
        class="w-full"
        :model-value="web.error_log_level"
        :items="levels"
        @update:model-value="set({ error_log_level: $event })"
      />
    </SettingRow>
    <SettingList
      name="redirects"
      :label="t.redirects"
      v-bind="about('redirects')"
    >
      <li
        v-for="(r, i) in web.redirects"
        :key="i"
        class="flex items-center gap-2 py-1 pr-1.5 pl-3"
      >
        <span class="min-w-0 flex-1 break-all select-text">{{ r.from }} → {{ r.to }} ({{ r.status }})</span>
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-trash-2"
          :aria-label="`${text.common.remove} ${r.from}`"
          @click="set({ redirects: without(web.redirects, i) })"
        />
      </li>
      <template #add>
        <form
          class="flex flex-wrap gap-2"
          @submit.prevent="addRedirect"
        >
          <UInput
            v-model="redirect.from"
            class="min-w-36 flex-1"
            :placeholder="t.redirectFrom"
            :aria-label="t.redirectFrom"
          />
          <UInput
            v-model="redirect.to"
            class="min-w-36 flex-1"
            :placeholder="t.redirectTo"
            :aria-label="t.redirectTo"
          />
          <USelect
            v-model="redirect.status"
            class="w-20"
            :items="statuses"
            :aria-label="t.redirectStatus"
          />
          <UButton
            type="submit"
            color="neutral"
            variant="outline"
            :label="text.common.add"
            :disabled="!redirect.from || !redirect.to"
          />
        </form>
      </template>
    </SettingList>
    <SettingList
      name="headers"
      :label="t.headers"
      v-bind="about('headers')"
    >
      <li
        v-for="(h, i) in web.headers"
        :key="i"
        class="flex items-center gap-2 py-1 pr-1.5 pl-3"
      >
        <span class="min-w-0 flex-1 break-all select-text">{{ h.name }}: {{ h.value }}</span>
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-trash-2"
          :aria-label="`${text.common.remove} ${h.name}`"
          @click="set({ headers: without(web.headers, i) })"
        />
      </li>
      <template #add>
        <form
          class="flex gap-2"
          @submit.prevent="addHeader"
        >
          <UInput
            v-model="header.name"
            class="min-w-0 flex-1"
            :placeholder="t.headerName"
            :aria-label="t.headerName"
          />
          <UInput
            v-model="header.value"
            class="min-w-0 flex-1"
            :placeholder="t.headerValue"
            :aria-label="t.headerValue"
          />
          <UButton
            type="submit"
            color="neutral"
            variant="outline"
            :label="text.common.add"
            :disabled="!header.name"
          />
        </form>
      </template>
    </SettingList>
    <SettingRow
      :label="t.port"
      :hint="t.portHint"
    >
      <span class="select-text">{{ project.server.port }}</span>
    </SettingRow>
  </fieldset>
  <CommandDialog
    v-if="adding"
    site
    kind="process"
    :command="null"
    :project="project"
    @close="adding = false"
  />
</template>
