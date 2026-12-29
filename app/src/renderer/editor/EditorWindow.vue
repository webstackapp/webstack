<script setup lang="ts">
// The config editor window: one config file of a project or a service.
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { configFileAt, isGenerated, isServiceFile, type ConfigFileId, type ConfigFileView } from '@shared/config-file'
import type { InstanceView, ServicesView } from '@shared/service'
import type { ConfigError, ProjectState } from '@shared/status'
import { call, errorOf } from '../api'
import AppDialog from '../components/AppDialog.vue'
import Notice from '../components/Notice.vue'
import { text as ui } from '../text'
import { createEditor, type CodeEditor } from './code'

const query = new URLSearchParams(window.location.search)
/** ID of the project or the service. */
const owner = query.get('owner')!
const file = query.get('file') as ConfigFileId
const generated = isGenerated(file)
const service = isServiceFile(file)
const manualFile = file.endsWith('/manual.conf')
const t = ui.config

const view = shallowRef<ConfigFileView | null>(null)
/** The text on disk that the edit started from. */
const base = ref('')
const doc = ref('')
/** Different text on disk, while the user has unsaved changes (EDT-8). */
const disk = ref<string | null>(null)
const error = shallowRef<ConfigError | null>(null)
const state = ref<ProjectState>('stopped')
const problem = ref<string | null>(null)
/** The service of the file. */
const instance = shallowRef<InstanceView | null>(null)
const failed = computed(() => (instance.value?.state === 'failed' ? instance.value.detail : null))
const comparing = ref(false)
const asking = ref(false)
let leaving = false

const box = useTemplateRef<HTMLElement>('box')
let editor: CodeEditor | null = null

// The editor uses `\n`. A save keeps the line ends of the file.
const lines = (raw: string): string => raw.replace(/\r\n?/g, '\n')
const raw = (s: string): string => (base.value.includes('\r\n') ? s.replaceAll('\n', '\r\n') : s)
const dirty = computed(() => lines(base.value) !== doc.value)
const valid = computed(() => (view.value?.valid == null ? null : lines(view.value.valid)))

const label = t.files[file]
watch([view, dirty], () => {
  document.title = `${dirty.value ? '* ' : ''}${view.value?.owner ?? owner} - ${label}`
})

/** The error can be in a different file of the same config. */
const errorFile = computed(() => configFileAt(owner, error.value?.file ?? null))
const errorName = computed(() => {
  if (errorFile.value === file) return null
  return errorFile.value ? t.files[errorFile.value] : (error.value?.file ?? null)
})
function mark(): void {
  const e = error.value
  // The line number is for the text on disk.
  if (e && dirty.value) return
  editor?.mark(e?.line && errorFile.value === file ? { line: e.line, message: e.message } : null)
}
watch(error, mark)

// One step after the other, so a read cannot give the text from before a save.
let last: Promise<unknown> = Promise.resolve()
function queue<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work)
  last = next.catch(() => undefined)
  return next
}

async function read(): Promise<void> {
  const r = await call('config:read', owner, file)
  if (!r.ok) return void (problem.value = r.error.message)
  view.value = r.value
  const { text } = r.value
  if (!editor) {
    base.value = text
    doc.value = lines(text)
    await nextTick()
    editor = createEditor(box.value!, { file, label, text: doc.value, changed: (s) => (doc.value = s) })
    return mark()
  }
  if (text !== base.value && dirty.value && lines(text) !== doc.value) return void (disk.value = text)
  disk.value = null
  if (text === base.value) return
  load(text)
}

function load(text: string): void {
  disk.value = null
  base.value = text
  editor!.set(lines(text))
  mark()
}

// The button goes away or is disabled, so the focus goes back to the text.
function loadDisk(): void {
  load(disk.value!)
  editor!.focus()
}
function keepMine(): void {
  base.value = disk.value!
  disk.value = null
  editor!.focus()
}

async function write(): Promise<boolean> {
  if (!dirty.value) return true
  const text = raw(doc.value)
  const r = await call('config:save', owner, file, text, base.value)
  if (!r.ok) {
    if (r.error.code === 'CHANGED') await read()
    else problem.value = r.error.message
    return false
  }
  base.value = text
  error.value = r.value.error
  problem.value = r.value.problem && t.notChecked(r.value.problem)
  if (!r.value.error && !r.value.problem) view.value = { ...view.value!, valid: text }
  return true
}
const save = (): Promise<boolean> => queue(write)

function revert(): void {
  editor!.set(valid.value!)
  editor!.focus()
}
async function saveNow(): Promise<void> {
  await save()
  editor!.focus()
}

async function saveAndClose(): Promise<void> {
  asking.value = false
  if (await save()) window.close()
}
function discard(): void {
  leaving = true
  window.close()
}

async function compare(): Promise<void> {
  if (comparing.value) editor!.compare(null)
  else {
    const r = await call('config:compare', owner)
    if (!r.ok) return void (problem.value = r.error.message)
    editor!.compare(lines(r.value))
  }
  comparing.value = !comparing.value
  editor!.focus()
}

async function editManual(): Promise<void> {
  problem.value =
    (view.value!.manual ? null : await errorOf(call('projects:set-manual', owner, true))) ??
    (await errorOf(call('config:edit', owner, file.replace('generated', 'manual.conf') as ConfigFileId)))
  if (problem.value === null) window.close()
}

async function act(channel: 'config:open' | 'config:reveal'): Promise<void> {
  problem.value = await errorOf(call(channel, owner, file))
}

/** A service reads the file when it starts. Why it does not start is in its state. */
async function restart(): Promise<void> {
  if (dirty.value && !(await save())) return
  await call('services:restart', owner)
}

const menu = [
  { label: t.open, icon: 'i-lucide-external-link', onSelect: () => void act('config:open') },
  { label: t.reveal, icon: 'i-lucide-folder', onSelect: () => void act('config:reveal') },
]

/** The keys also work when a button has the focus. The text editor handles its own keys first. */
function onKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || asking.value || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
  if (e.key === 's' && !generated) void save()
  else if (e.key === 'f') editor?.find()
  else return
  e.preventDefault()
}

const refresh = (): void => void queue(read)
const beforeUnload = (e: BeforeUnloadEvent): void => {
  if (!dirty.value || leaving) return
  e.preventDefault()
  asking.value = true
}
const showService = (v: ServicesView): void => void (instance.value = v.instances.find((i) => i.id === owner) ?? null)
const stop = [
  window.webstack.on('config:change', refresh),
  window.webstack.on('projects:status', (s) => {
    if (service || s.id !== owner) return
    error.value = s.config_error
    state.value = s.state
  }),
  window.webstack.on('services:change', (v) => service && showService(v)),
]

onMounted(async () => {
  // The app does not watch the project while it is stopped.
  window.addEventListener('focus', refresh)
  window.addEventListener('beforeunload', beforeUnload)
  window.addEventListener('keydown', onKey)
  await queue(read)
  if (service) return showService(await call('services:list'))
  const status = (await call('projects:statuses')).find((s) => s.id === owner)
  if (!status) return
  error.value = status.config_error
  state.value = status.state
})
onUnmounted(() => {
  for (const f of stop) f()
  window.removeEventListener('focus', refresh)
  window.removeEventListener('beforeunload', beforeUnload)
  window.removeEventListener('keydown', onKey)
  editor?.destroy()
})
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b border-default px-4 py-2">
      <h1
        class="min-w-0 truncate text-base font-semibold text-highlighted"
        :title="`${view?.owner ?? owner} - ${label}`"
      >
        {{ view?.owner ?? owner }} - {{ label }}
      </h1>
      <UBadge
        v-if="dirty"
        color="warning"
        variant="subtle"
        data-testid="unsaved"
        :label="t.unsaved"
      />
      <span class="flex-1" />
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-search"
        :label="t.find"
        @click="editor?.find()"
      />
      <template v-if="!generated">
        <UButton
          v-if="manualFile && view?.manual"
          color="neutral"
          variant="ghost"
          icon="i-lucide-diff"
          :label="comparing ? t.compareEnd : t.compare"
          :aria-pressed="comparing"
          @click="compare"
        />
        <UButton
          v-if="!service"
          color="neutral"
          variant="ghost"
          icon="i-lucide-undo-2"
          :label="t.revert"
          :disabled="valid === null || valid === doc"
          @click="revert"
        />
      </template>
      <UDropdownMenu
        :items="menu"
        :content="{ align: 'end' }"
      >
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-ellipsis"
          :aria-label="ui.common.more"
        />
      </UDropdownMenu>
      <UButton
        v-if="!generated"
        :label="t.save"
        :disabled="!dirty"
        @click="saveNow"
      />
    </header>
    <Notice
      v-if="generated && view"
      class="rounded-none"
    >
      {{ view.manual ? t.generatedUnused : t.generated }}
      <template #actions>
        <UButton
          color="neutral"
          variant="outline"
          :label="view.manual ? t.editManual : t.takeOver"
          @click="editManual"
        />
      </template>
    </Notice>
    <Notice
      v-if="manualFile && view && !view.manual"
      class="rounded-none"
    >
      {{ t.backup }}
    </Notice>
    <Notice
      v-if="instance && (instance.restart || failed !== null)"
      class="rounded-none"
      data-testid="service"
    >
      {{ failed ?? ui.services.restartNeeded }}
      <template #actions>
        <UButton
          color="neutral"
          variant="outline"
          :label="failed === null ? ui.services.restart : ui.overview.startAgain"
          @click="restart"
        />
      </template>
    </Notice>
    <Notice
      v-if="disk !== null"
      class="rounded-none"
      data-testid="changed"
    >
      {{ t.changed }}
      <template #actions>
        <UButton
          color="neutral"
          variant="outline"
          :label="t.keepMine"
          @click="keepMine"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="t.loadDisk"
          @click="loadDisk"
        />
      </template>
    </Notice>
    <div
      ref="box"
      class="min-h-0 flex-1"
    />
    <section
      v-if="error || problem"
      class="max-h-40 shrink-0 overflow-y-auto border-t border-default px-4 py-2 select-text"
      role="alert"
    >
      <template v-if="error">
        <p class="font-mono text-xs break-words whitespace-pre-line text-error">
          {{ t.error(errorName, error) }}
        </p>
        <p
          v-if="state === 'running'"
          class="mt-1"
        >
          {{ t.lastValid }}
        </p>
      </template>
      <p v-if="problem">
        {{ problem }}
      </p>
    </section>
    <AppDialog
      v-if="asking"
      :title="t.closeTitle"
      @close="asking = false"
    >
      <p>{{ t.closeText(label) }}</p>
      <template #footer>
        <UButton
          color="neutral"
          variant="outline"
          :label="ui.common.cancel"
          @click="asking = false"
        />
        <UButton
          color="error"
          variant="outline"
          :label="t.discard"
          @click="discard"
        />
        <UButton
          :label="t.save"
          @click="saveAndClose"
        />
      </template>
    </AppDialog>
  </div>
</template>
