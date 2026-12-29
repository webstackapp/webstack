<script setup lang="ts">
// Adds or changes a process or a task (PROC-1 to PROC-3, PROC-10, PROC-16).
import { computed, reactive, ref, useTemplateRef } from 'vue'
import { devHostname, proxyCommand, type CommandInput, type Project, type ProjectCommand, type ProjectPatch } from '@shared/project'
import { uniqueId } from '@shared/slug'
import AppDialog from '../../components/AppDialog.vue'
import EnvList from '../../components/EnvList.vue'
import SettingRow from '../../components/SettingRow.vue'
import { useProjectsStore } from '../../stores/projects'
import { text } from '../../text'

const props = defineProps<{
  project: Project
  kind: ProjectCommand['kind']
  /** Null: a new command. */
  command: ProjectCommand | null
  /** The new process answers the requests of the site, so the project goes to proxy mode. */
  site?: boolean
}>()
const emit = defineEmits<{ close: [saved?: string] }>()
const projects = useProjectsStore()
const t = text.command

const old = props.command
const http = old?.serves_http
const form = reactive({
  name: old?.name ?? '',
  cwd: old?.cwd ?? '',
  cmd: old?.cmd ?? '',
  autostart: old?.autostart ?? true,
  policy: old?.restart.policy ?? ('on-failure' as const),
  web: old ? http !== null : props.site === true,
  hostname: http?.hostname ?? '',
  port: http?.fixed ? String(http.port) : '',
  start_timeout: String(http?.timeout_s ?? 60),
  stop_timeout: String(old?.stop_timeout_s ?? 10),
})
const env = ref(old?.env ?? [])
const setEnv = (list: ProjectCommand['env']): Promise<boolean> => {
  env.value = list
  return Promise.resolve(true)
}
const variables = useTemplateRef('variables')

const id = computed(() => old?.id ?? uniqueId(form.name, new Set(props.project.commands.map((c) => c.id)), 28))
/** The site has the addresses of the project, so its process needs no other one. */
const isSite = computed(() => props.site === true || (old !== null && proxyCommand(props.project)?.id === old.id))
const suggested = computed(() => devHostname(id.value, props.project.hostnames[0]!))
/** A process next to the site is for the browser, so it usually needs an address. */
function setWeb(on: boolean): void {
  form.web = on
  if (on && !isSite.value && !form.hostname && form.name.trim()) form.hostname = suggested.value
}

const { php, node } = props.project
const uses = [php && text.phpLine(php.line), node && `Node ${node.line}`, node && text.packageManagers[node.pm]].filter((x) => x !== null)
const webHint = computed(() => (!form.web ? t.webOff : form.port ? t.webFixed : http && !http.fixed ? t.webPort(http.port) : t.webNewPort))
const policies = (['on-failure', 'always', 'never'] as const).map((value) => ({ value, label: t.policies[value] }))

const VITE = 'server: { origin: process.env.WEBSTACK_DEV_URL }'
const copied = ref(false)
async function copy(): Promise<void> {
  await navigator.clipboard.writeText(VITE)
  copied.value = true
}

const more = ref(false)
const error = ref<string | null>(null)
async function update(commands: CommandInput[], patch: ProjectPatch = {}): Promise<void> {
  error.value = await projects.update(props.project.id, { commands, ...patch })
}

async function save(): Promise<void> {
  if (variables.value && !(await variables.value.flush())) return
  const command: CommandInput = {
    id: id.value,
    name: form.name.trim(),
    kind: props.kind,
    cmd: form.cmd.trim(),
    cwd: form.cwd.trim(),
    env: env.value,
    ...(props.kind === 'process' && {
      autostart: form.autostart,
      restart: { ...old?.restart, policy: form.policy },
      stop_timeout_s: Number(form.stop_timeout),
      serves_http: form.web
        ? {
            ...(form.port ? { port: Number(form.port), fixed: true } : { fixed: false }),
            timeout_s: Number(form.start_timeout),
            hostname: isSite.value ? null : form.hostname.trim() || null,
          }
        : null,
    }),
  }
  const { commands } = props.project
  await update(
    old ? commands.map((c) => (c.id === old.id ? command : c)) : [...commands, command],
    props.site ? { mode: 'proxy', proxy_command: command.id } : {},
  )
  if (error.value === null) emit('close', command.id)
}

const removing = ref(false)
async function remove(): Promise<void> {
  removing.value = false
  await update(props.project.commands.filter((c) => c.id !== old!.id))
  if (error.value === null) emit('close')
}
</script>

<template>
  <AppDialog
    wide
    :title="t.titles[kind][old ? 'edit' : 'add']"
    @close="$emit('close')"
  >
    <form
      id="command"
      class="space-y-4"
      @submit.prevent="save"
    >
      <div class="grid grid-cols-[1fr_2fr] gap-4">
        <UFormField :label="t.name">
          <UInput
            v-model="form.name"
            class="w-full"
            maxlength="100"
            spellcheck="false"
          />
        </UFormField>
        <UFormField
          :label="t.folder"
          :help="t.folderHint"
        >
          <UInput
            v-model="form.cwd"
            class="w-full"
            spellcheck="false"
            :placeholder="t.folderPlaceholder"
          />
        </UFormField>
      </div>
      <UFormField
        :label="t.cmd"
        :help="t.uses(uses, form.web)"
      >
        <UInput
          v-model="form.cmd"
          class="w-full"
          spellcheck="false"
          :ui="{ base: 'font-mono' }"
        />
      </UFormField>
      <div
        v-if="kind === 'process'"
        class="divide-y divide-default rounded-lg border border-default px-3"
      >
        <SettingRow :label="t.autostart">
          <USwitch v-model="form.autostart" />
        </SettingRow>
        <SettingRow
          :label="t.restart"
          :hint="form.policy === 'never' ? undefined : t.restartHint(old?.restart.max_retries ?? 5)"
        >
          <USelect
            v-model="form.policy"
            class="w-full"
            :items="policies"
          />
        </SettingRow>
        <SettingRow
          :label="t.web"
          :hint="webHint"
        >
          <USwitch
            :model-value="form.web"
            :disabled="site"
            @update:model-value="setWeb"
          />
        </SettingRow>
        <SettingRow
          v-if="form.web && !isSite"
          :label="t.address"
          :hint="t.addressHint"
        >
          <UInput
            v-model="form.hostname"
            class="w-full"
            spellcheck="false"
            :placeholder="suggested"
          />
        </SettingRow>
        <div
          v-if="form.web && !isSite && form.hostname && project.mode === 'php'"
          class="py-2 text-xs text-muted"
        >
          {{ t.vite }}
          <div class="flex items-center gap-2">
            <code class="min-w-0 flex-1 rounded bg-elevated px-2 py-1 break-all select-text">{{ VITE }}</code>
            <UButton
              color="neutral"
              variant="ghost"
              :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
              :label="copied ? t.copied : t.copy"
              @click="copy"
            />
          </div>
        </div>
      </div>
    </form>
    <!-- Not in the form above, because the list of variables has a form of its own. -->
    <UCollapsible
      v-model:open="more"
      :unmount-on-hide="false"
    >
      <UButton
        color="neutral"
        variant="ghost"
        :icon="more ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
        :label="t.more[kind]"
      />
      <template #content>
        <div class="px-3">
          <EnvList
            ref="variables"
            name="command-env"
            :label="t.env"
            :hint="t.envHint"
            :list="env"
            :save="setEnv"
          />
          <div
            v-if="kind === 'process'"
            class="divide-y divide-default"
          >
            <SettingRow
              :label="t.stopTimeout"
              :hint="t.stopTimeoutHint"
            >
              <UInput
                v-model="form.stop_timeout"
                type="number"
                class="w-28"
              >
                <template #trailing>
                  <span class="text-xs text-muted">{{ text.common.seconds }}</span>
                </template>
              </UInput>
            </SettingRow>
            <template v-if="form.web">
              <SettingRow
                :label="t.startTimeout"
                :hint="t.startTimeoutHint"
              >
                <UInput
                  v-model="form.start_timeout"
                  type="number"
                  class="w-28"
                >
                  <template #trailing>
                    <span class="text-xs text-muted">{{ text.common.seconds }}</span>
                  </template>
                </UInput>
              </SettingRow>
              <SettingRow
                :label="t.port"
                :hint="t.portHint"
              >
                <UInput
                  v-model="form.port"
                  type="number"
                  class="w-28"
                  :placeholder="t.portAuto"
                />
              </SettingRow>
            </template>
          </div>
        </div>
      </template>
    </UCollapsible>
    <p
      v-if="error"
      class="whitespace-pre-line text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        v-if="old"
        class="mr-auto"
        color="error"
        variant="ghost"
        :label="t.delete"
        @click="removing = true"
      />
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        type="submit"
        form="command"
        :label="text.common.save"
        :disabled="!form.name.trim() || !form.cmd.trim()"
      />
    </template>
  </AppDialog>
  <AppDialog
    v-if="old && removing"
    :title="t.deleteTitle(old.name)"
    @close="removing = false"
  >
    <p>{{ t.deletes }}</p>
    <!-- Cancel is first, so it gets the focus. -->
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="removing = false"
      />
      <UButton
        color="error"
        :label="t.delete"
        @click="remove"
      />
    </template>
  </AppDialog>
</template>
