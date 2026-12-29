<script setup lang="ts">
// New project on one page (PRJ-10 to PRJ-17, PRJ-22). Each setting has a
// default or comes from the folder, so only a folder is necessary (PRJ-11).
import { computed, nextTick, onUnmounted, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { detectedProject, type Detection } from '@shared/detect'
import { bytes } from '@shared/format'
import { repositoryName, type CloneInput, type GitRun } from '@shared/git'
import { checkHostname, hostnameWarnings } from '@shared/hostname'
import type { CommandInput, NewProject, Project, WebSettings } from '@shared/project'
import { missingBuilds } from '@shared/runtimes'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import GitMissing from '../../components/GitMissing.vue'
import GitOutput from '../../components/GitOutput.vue'
import InstallNeeds from '../../components/InstallNeeds.vue'
import Notice from '../../components/Notice.vue'
import { useGitStore } from '../../stores/git'
import type { ProjectSource } from '../../stores/new-project'
import { useProjectsStore } from '../../stores/projects'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'

const props = defineProps<{ source: ProjectSource }>()
const emit = defineEmits<{ close: [] }>()
const router = useRouter()
const projects = useProjectsStore()
const runtimes = useRuntimesStore()
const system = useSystemStore()
const git = useGitStore()
const saved = useSettingsStore().settings!.defaults
const defaults = { ...saved, php_line: system.defaults.php, node_line: system.defaults.node }
const t = text.newProject
/** A menu cannot have an empty value. */
const NO_NODE = 'none'
/** The app reads a folder after this time without a new character. */
const TYPING_MS = 300
const NO_WEB = { document_root: '', url_handling: 'none' as WebSettings['url_handling'] }

const form = reactive({
  source: props.source,
  name: t.defaultName,
  root: '',
  hostname: '',
  mode: 'php' as Project['mode'],
  php_line: defaults.php_line,
  node_line: NO_NODE,
  /** The command of the development server. */
  command: '',
  server: defaults.server,
  ...NO_WEB,
  https: defaults.https,
  /** Run the install tasks after the creation (PRJ-16). */
  install: true,
  /** The address and the branch to clone (PRJ-13). */
  url: '',
  branch: '',
  /** Make a repository in the new folder (PRJ-14). */
  git_init: false,
})
/** What the app found in the existing folder. */
const detection = ref<Detection | null>(null)
// The name sets the folder and the address, until the user changes them.
const own = reactive({ root: false, hostname: false })
const changing = ref(false)
/** An error of the folder shows at its field. */
const error = ref<{ text: string; folder: boolean } | null>(null)
const alert = useTemplateRef('alert')
const busy = ref(false)

/** The project without the changes of the user. */
const base = computed(() => (detection.value ? detectedProject(detection.value, defaults) : null))

function useFolder(found: Detection | null): void {
  detection.value = found
  const project = base.value
  form.mode = project?.mode ?? 'php'
  form.php_line = project?.php_line ?? defaults.php_line
  form.node_line = project?.node?.line ?? NO_NODE
  form.command = project?.commands?.find((c) => c.kind === 'process')?.cmd ?? ''
  Object.assign(form, NO_WEB, project?.web)
}

function setMode(mode: Project['mode']): void {
  form.mode = mode
  if (mode === 'proxy' && form.node_line === NO_NODE) form.node_line = defaults.node_line ?? NO_NODE
}

let last = 0
let typing: ReturnType<typeof setTimeout> | undefined
/** The last path that the user completed. */
let used = ''
async function propose(from: { name: string } | { root: string }, showError = true): Promise<void> {
  const run = ++last
  const [p, found] = await Promise.all([call('projects:propose', from), 'root' in from ? call('projects:detect', from.root) : null])
  // A slow answer must not replace a newer one.
  if (run !== last) return
  useFolder(found?.ok ? found.value : null)
  error.value = showError && found && !found.ok ? { text: found.error.message, folder: true } : null
  if ('root' in from) form.name = p.name
  if (form.source !== 'existing' && !own.root) form.root = p.root
  if (!own.hostname) form.hostname = p.hostname
}

/** The clone that runs, or that ended. */
const clone = shallowRef<GitRun | null>(null)
const cloning = computed(() => clone.value?.state === 'running')
/** The user runs the clone in the terminal, so the app does not know its end. */
const inTerminal = ref(false)
/** The folder of a clone that is done. */
let cloned: string | null = null

watch(
  () => form.source,
  () => {
    form.root = cloned ?? ''
    own.root = cloned !== null
    cloned = null
    used = form.root
    error.value = null
    clone.value = null
    inTerminal.value = false
    if (form.source === 'new') form.name = t.defaultName
    if (form.source === 'existing' && form.root) void propose({ root: form.root })
    // Without an address, there is no name for the folder.
    else if (form.source !== 'git' || form.url) void propose({ name: form.source === 'git' ? repositoryName(form.url) : form.name })
  },
  { immediate: true },
)

function setUrl(url: string): void {
  form.url = url
  const name = repositoryName(url)
  if (name) void propose({ name })
}
const cloneInput = (): CloneInput => ({ url: form.url.trim(), branch: form.branch.trim() || null, root: form.root.trim() })
const stopClone = window.webstack.on('git:clone', (run) => {
  if (cloning.value) clone.value = run
})
onUnmounted(() => {
  stopClone()
  if (cloning.value) void call('git:cancel-clone')
})

/** After the clone, the folder is an existing folder with settings to find. */
function useClone(root: string): void {
  cloned = root
  form.source = 'existing'
}

async function getRepository(): Promise<void> {
  if (!canClone.value) return
  error.value = null
  inTerminal.value = false
  const input = cloneInput()
  clone.value = { action: 'clone', state: 'running', command: 'git clone', output: '', needs_answer: false }
  const r = await call('git:clone', input)
  clone.value = r.ok ? r.value : null
  if (!r.ok) error.value = { text: r.error.message, folder: false }
  else if (r.value.state === 'done') useClone(input.root)
}
async function cloneInTerminal(): Promise<void> {
  const problem = await errorOf(call('git:clone-terminal', cloneInput()))
  error.value = problem === null ? null : { text: problem, folder: false }
  inTerminal.value = problem === null
}
async function useTerminalClone(): Promise<void> {
  const root = form.root.trim()
  const problem = await errorOf(call('git:check-clone', root))
  error.value = problem === null ? null : { text: problem, folder: false }
  if (problem === null) useClone(root)
}

function setName(name: string): void {
  form.name = name
  void propose({ name })
}

function setRoot(root: string): void {
  form.root = root
  own.root = true
  used = ''
  clearTimeout(typing)
  if (form.source === 'existing' && root) typing = setTimeout(() => void propose({ root }, false), TYPING_MS)
}

/** If the window loses the focus, the field stays the active element, and the user can still type. */
function leaveRoot(event: FocusEvent): void {
  if (document.activeElement !== event.target && form.root !== used) useRoot()
}

/** The path is complete. */
function useRoot(): void {
  clearTimeout(typing)
  used = form.root
  if (form.source === 'existing' && form.root) void propose({ root: form.root })
}

async function browse(): Promise<void> {
  const folder = await call('dialog:folder', text.folders.project, form.root || defaults.projects_folder || undefined)
  if (!folder) return
  // A clone needs a new folder.
  const name = form.source === 'git' ? repositoryName(form.url) : ''
  setRoot(name ? `${folder.replace(/[/\\]$/, '')}${folder.includes('\\') ? '\\' : '/'}${name}` : folder)
  useRoot()
}

const hostname = computed(() => checkHostname(form.hostname))
const hostnameError = computed(() => (hostname.value.ok ? undefined : hostname.value.reason))
const warnings = computed(() => {
  const h = hostname.value
  return h.ok ? hostnameWarnings(h.hostname).map((w) => text.hostnames.warnings[w](h.hostname)) : []
})
const complete = computed(() => form.root.trim() !== '' && form.name.trim() !== '' && hostname.value.ok)

const canClone = computed(() => git.view.installed && !cloning.value && form.url.trim() !== '' && form.root.trim() !== '')

const php = computed(() => (form.mode === 'php' ? { line: form.php_line } : null))
const node = computed((): Project['node'] => {
  if (form.node_line === NO_NODE) return null
  const { pm, line } = detection.value?.package_manager?.value ?? { pm: defaults.package_manager, line: null }
  return { line: form.node_line, pm, pm_line: line }
})
const usesNode = computed(() => form.mode === 'proxy' || base.value?.node !== undefined || node.value !== null)

/** The processes and tasks that work with the settings of the form. */
const commands = computed((): CommandInput[] => {
  const found = (base.value?.commands ?? []).filter((c) => (c.id === 'composer-install' ? php.value : c.kind === 'task' ? node.value : node.value || form.mode === 'proxy'))
  if (form.mode !== 'proxy') return found
  const cmd = form.command.trim()
  const server = found.find((c) => c.kind === 'process')
  const others = found.filter((c) => c !== server)
  return cmd ? [server ? { ...server, cmd } : { id: 'server', name: t.server, kind: 'process', cmd, serves_http: {} }, ...others] : others
})
const tasks = computed(() => commands.value.filter((c) => c.kind === 'task'))

/** Each fact of the summary, with the file that it comes from. */
const facts = computed(() => {
  const d = detection.value
  const from = (file?: string | null): string | undefined => (file ? t.foundIn(file) : undefined)
  const preset = d?.file && d.mode === form.mode ? { label: t.presets[d.preset], title: from(d.file) } : { label: t.types[form.mode], title: undefined }
  const root = form.mode === 'proxy' ? '' : form.document_root.trim()
  return [
    { icon: 'i-lucide-shapes', ...preset },
    ...(php.value ? [{ icon: 'i-lucide-file-code', label: text.phpLine(form.php_line), title: d?.php?.value === form.php_line ? from(d.php.file) : undefined }] : []),
    ...(node.value
      ? [{
          icon: 'i-lucide-hexagon', label: `Node ${node.value.line}, ${text.packageManagers[node.value.pm]}`,
          title: from((d?.node?.value === form.node_line ? d.node.file : null) ?? d?.package_manager?.file),
        }]
      : []),
    ...commands.value.filter((c) => c.kind === 'process').map((c) => ({ icon: 'i-lucide-square-terminal', label: c.cmd, title: t.process })),
    { icon: 'i-lucide-server', label: text.server[form.server] },
    ...(root ? [{ icon: 'i-lucide-folder', label: root }] : []),
    { icon: form.https ? 'i-lucide-lock' : 'i-lucide-globe', label: `${form.https ? 'https' : 'http'}://${form.hostname}` },
  ] as { icon: string; label: string; title?: string }[]
})
/** What the project downloads after its creation. An old catalog needs a confirmation first, which the project screen has. */
const missing = computed(() =>
  runtimes.view.catalog.expired ? [] : missingBuilds(runtimes.view.packages, { php: php.value, node: node.value, server: form.server }),
)
const needs = computed(() => [...new Set(missing.value.flatMap((m) => m.needs))])

const SOURCE_ICONS = { new: 'i-lucide-folder-plus', existing: 'i-lucide-folder-open', git: 'i-lucide-git-branch' }
const sources = (['new', 'existing', 'git'] as const).map((value) => ({ value, label: t.sources[value], icon: SOURCE_ICONS[value] }))
const types = (['php', 'static', 'proxy'] as const).map((value) => ({ value, label: t.types[value] }))
const servers = (['nginx', 'apache'] as const).map((value) => ({ value, label: text.server[value] }))
const nodeLines = computed(() => {
  const lines = system.nodeOptions
  const known = form.node_line === NO_NODE || lines.some((l) => l.value === form.node_line)
  return [{ value: NO_NODE, label: t.noNode }, ...(known ? [] : [{ value: form.node_line, label: form.node_line }]), ...lines]
})
const urlHandling = (['none', 'front-controller', 'wordpress'] as const).map((value) => ({ value, label: text.web.urlHandlingOptions[value] }))

async function create(): Promise<void> {
  if (!complete.value || busy.value) return
  busy.value = true
  const project: NewProject = {
    name: form.name,
    root: form.root.trim(),
    mode: form.mode,
    ...(form.mode === 'php' ? { php_line: form.php_line, php_extensions: base.value?.php_extensions } : {}),
    node: node.value,
    commands: commands.value,
    server: form.server,
    hostnames: [form.hostname],
    https: form.https ? 'redirect' : 'off',
    web: { document_root: form.document_root.trim(), url_handling: form.url_handling },
    create_folder: form.source === 'new',
  }
  const r = await projects.create(project)
  busy.value = false
  if ('error' in r) {
    error.value = { text: r.error, folder: false }
    await nextTick()
    // Below the settings, it can be outside the visible part.
    alert.value?.scrollIntoView({ block: 'nearest' })
    return
  }
  // The Git part of the project screen shows a problem.
  if (form.source === 'new' && form.git_init) await call('git:init', r.id)
  // The dialog showed the downloads and the tasks. If one fails, the project has a button to try again (PRJ-15).
  void call('projects:prepare', r.id, form.install ? tasks.value.map((c) => c.id) : [])
  emit('close')
  await router.push({ name: 'project', params: { id: r.id } })
}
</script>

<template>
  <AppDialog
    wide
    :title="t.title"
    @close="$emit('close')"
  >
    <URadioGroup
      v-model="form.source"
      variant="card"
      orientation="horizontal"
      indicator="hidden"
      :aria-label="t.source"
      :items="sources"
      :disabled="cloning"
    />
    <template v-if="form.source === 'git'">
      <Notice v-if="!git.view.installed">
        <GitMissing />
      </Notice>
      <div class="grid grid-cols-3 gap-3">
        <UFormField
          class="col-span-2"
          :label="t.gitUrl"
        >
          <UInput
            class="w-full"
            spellcheck="false"
            autofocus
            :placeholder="t.gitUrlPlaceholder"
            :disabled="cloning"
            :model-value="form.url"
            @update:model-value="setUrl(String($event))"
          />
        </UFormField>
        <UFormField :label="t.branch">
          <UInput
            v-model="form.branch"
            class="w-full"
            spellcheck="false"
            :placeholder="t.branchPlaceholder"
            :disabled="cloning"
          />
        </UFormField>
      </div>
    </template>
    <UFormField
      v-if="form.source === 'new'"
      :label="t.name"
    >
      <UInput
        class="w-full"
        maxlength="100"
        autofocus
        :model-value="form.name"
        @focus.once="($event.target as HTMLInputElement).select()"
        @update:model-value="setName(String($event))"
      />
    </UFormField>
    <UFormField
      :label="t.folder"
      :hint="form.source === 'existing' ? undefined : t.folderNew"
      :error="error?.folder ? error.text : undefined"
    >
      <UFieldGroup class="w-full">
        <UInput
          class="w-full"
          spellcheck="false"
          :placeholder="t.folderNeeded"
          :disabled="cloning"
          :model-value="form.root"
          @update:model-value="setRoot(String($event))"
          @blur="leaveRoot"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.browse"
          :disabled="cloning"
          @click="browse"
        />
      </UFieldGroup>
    </UFormField>

    <GitOutput
      v-if="clone"
      :run="clone"
      @cancel="call('git:cancel-clone')"
      @terminal="cloneInTerminal"
    />
    <div
      v-if="inTerminal"
      class="flex items-center gap-2 text-muted"
    >
      <p class="flex-1">
        {{ t.useClone }}
      </p>
      <UButton
        color="neutral"
        variant="outline"
        :label="t.useFolder"
        @click="useTerminalClone"
      />
    </div>
    <UCheckbox
      v-if="form.source === 'new' && git.view.installed"
      v-model="form.git_init"
      :label="t.gitInit"
    />

    <section
      v-if="form.source === 'new' || (form.source === 'existing' && form.root)"
      class="rounded-lg border border-default bg-elevated/40 p-3"
    >
      <header class="flex items-center justify-between">
        <h3 class="font-medium text-highlighted">
          {{ detection?.file ? t.found : t.settings }}
        </h3>
        <UButton
          size="xs"
          color="neutral"
          variant="outline"
          :label="changing ? t.hide : t.change"
          :aria-expanded="changing"
          @click="changing = !changing"
        />
      </header>
      <ul
        v-if="!changing"
        class="mt-2 flex flex-wrap gap-1.5"
      >
        <li
          v-for="f in facts"
          :key="f.icon"
          class="max-w-full"
          :title="f.title"
          :aria-label="f.title && `${f.label}. ${f.title}`"
        >
          <UBadge
            color="neutral"
            variant="outline"
            class="max-w-full bg-default"
            :icon="f.icon"
            :label="f.label"
          />
        </li>
      </ul>
      <div
        v-else
        class="mt-3 grid grid-cols-2 gap-3"
      >
        <UFormField
          v-if="form.source === 'existing'"
          class="col-span-2"
          :label="t.name"
        >
          <UInput
            v-model="form.name"
            class="w-full"
            maxlength="100"
          />
        </UFormField>
        <UFormField :label="t.type">
          <USelect
            class="w-full"
            :items="types"
            :model-value="form.mode"
            @update:model-value="setMode"
          />
        </UFormField>
        <UFormField
          v-if="form.mode === 'php'"
          :label="text.php.line"
        >
          <USelect
            v-model="form.php_line"
            class="w-full"
            :items="system.phpOptions"
          />
        </UFormField>
        <UFormField
          v-if="usesNode"
          :label="text.settings.nodeLine"
        >
          <USelect
            v-model="form.node_line"
            class="w-full"
            :items="nodeLines"
          />
        </UFormField>
        <UFormField :label="text.web.server">
          <USelect
            v-model="form.server"
            class="w-full"
            :items="servers"
          />
        </UFormField>
        <UFormField
          v-if="form.mode === 'proxy'"
          class="col-span-2"
          :label="t.command"
          :help="t.commandHint"
        >
          <UInput
            v-model="form.command"
            class="w-full"
            spellcheck="false"
            :placeholder="t.commandPlaceholder"
          />
        </UFormField>
        <UFormField
          v-if="form.mode !== 'proxy'"
          :label="text.web.documentRoot"
        >
          <UInput
            v-model="form.document_root"
            class="w-full"
            spellcheck="false"
            :placeholder="text.web.documentRootPlaceholder"
          />
        </UFormField>
        <UFormField
          v-if="form.mode !== 'proxy'"
          class="col-span-2"
          :label="text.web.urlHandling"
        >
          <USelect
            v-model="form.url_handling"
            class="w-full"
            :items="urlHandling"
          />
        </UFormField>
        <UFormField
          :label="t.address"
          :error="hostnameError"
        >
          <UInput
            v-model="form.hostname"
            class="w-full"
            spellcheck="false"
            @update:model-value="own.hostname = true"
          />
        </UFormField>
        <UFormField :label="text.hostnames.https">
          <USwitch
            v-model="form.https"
            class="min-h-7 items-center"
          />
        </UFormField>
      </div>
    </section>

    <Notice v-if="usesNode && !node && !system.nodeOptions.length">
      {{ t.noNodeLines }}
    </Notice>
    <UCheckbox
      v-if="tasks.length && form.source !== 'git'"
      v-model="form.install"
      :label="t.install(tasks.map((c) => c.cmd))"
    />
    <Notice
      v-for="w in [...(detection?.notes ?? []), ...warnings]"
      :key="w"
    >
      {{ w }}
    </Notice>
    <div
      v-if="missing.length && form.source !== 'git'"
      class="text-xs text-muted"
    >
      <p>{{ t.downloads(missing.map((m) => m.name), bytes(missing.reduce((n, m) => n + m.size, 0))) }}</p>
      <InstallNeeds :needs="needs" />
    </div>
    <p
      v-if="(error && !error.folder) || (hostnameError && !changing && form.source !== 'git')"
      ref="alert"
      class="whitespace-pre-line text-error"
      role="alert"
    >
      {{ error && !error.folder ? error.text : hostnameError }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        v-if="form.source === 'git'"
        :label="t.clone"
        :disabled="!canClone"
        :loading="cloning"
        @click="getRepository"
      />
      <UButton
        v-else
        :label="t.create"
        :disabled="!complete"
        :loading="busy"
        @click="create"
      />
    </template>
  </AppDialog>
</template>
