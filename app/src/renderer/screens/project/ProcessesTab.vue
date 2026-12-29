<script setup lang="ts">
// Processes and tasks (PROC-1 to PROC-6, PROC-13): one list, with the output of the selected one next to it.
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ago, duration } from '@shared/format'
import type { Project, ProjectCommand } from '@shared/project'
import { isLive, type CommandStatus } from '@shared/status'
import { call, errorOf } from '../../api'
import CommandOutput from '../../components/CommandOutput.vue'
import StateIcon from '../../components/StateIcon.vue'
import type { UiState } from '../../components/state'
import { useNow, useProjectActions } from '../../composables'
import { useRunsStore } from '../../stores/runs'
import { text } from '../../text'
import CommandDialog from './CommandDialog.vue'

type Kind = ProjectCommand['kind']
const props = defineProps<{ project: Project }>()
const runs = useRunsStore()
const actions = useProjectActions()
const now = useNow()
const t = text.processes

const statusOf = (id: string): CommandStatus =>
  runs.status(props.project.id).commands.find((c) => c.id === id) ?? { id, state: 'stopped', started: null, ended: null, exit_code: null, detail: null }

const ICONS: Record<CommandStatus['state'], UiState> = {
  stopped: 'stopped', starting: 'starting', restarting: 'starting', running: 'running', stopping: 'stopping', failed: 'degraded',
}
function describe({ kind, serves_http }: ProjectCommand, s: CommandStatus): string {
  const when = s.ended === null ? '' : ago(new Date(s.ended).toISOString(), now.value)
  switch (s.state) {
    case 'running':
      return s.detail ? t.states.silent : t.states.running(duration(now.value - (s.started ?? now.value)), serves_http?.port ?? null)
    case 'failed':
      return t.states.failed(when, s.exit_code)
    case 'stopped':
      if (s.started === null) return kind === 'task' ? t.states.notRun : t.states.stopped
      if (kind === 'process') return t.states.stopped
      return s.exit_code === null ? t.states.cancelled(when) : t.states.finished(when)
    default:
      return t.states[s.state]
  }
}

const groups = computed(() =>
  ([['process', t.processes, t.processesHint], ['task', t.tasks, t.tasksHint]] as const).map(([kind, title, hint]) => ({
    kind,
    title,
    hint,
    rows: props.project.commands
      .filter((c) => c.kind === kind)
      .map((command) => {
        const status = statusOf(command.id)
        const live = isLive(status)
        const note = describe(command, status)
        const action = live ? (kind === 'task' ? t.cancel : t.stop) : t.start
        return { command, status, live, note, icon: status.state === 'running' && status.detail ? 'degraded' as const : ICONS[status.state], action: action(command.name) }
      }),
  })),
)
const rows = computed(() => groups.value.flatMap((g) => g.rows))

const selected = ref<string | null>(null)
/** The notice about a failed task opens the tab with its output. */
const route = useRoute()
watch(() => route.query.command, (id) => typeof id === 'string' && (selected.value = id), { immediate: true })
const current = computed(() => rows.value.find((r) => r.command.id === selected.value) ?? rows.value[0])
/** The log of a task starts again with each run. */
const run = computed(() => {
  const { command, status } = current.value!
  return command.kind === 'process' ? command.id : `${command.id} ${status.state === 'starting' ? 0 : status.started}`
})
const output = useTemplateRef('output')

const error = ref<string | null>(null)
async function act(what: 'start' | 'stop' | 'restart', id: string): Promise<void> {
  selected.value = id
  // A failure is in the status too, and the row shows it.
  error.value = await errorOf(call(`commands:${what}`, props.project.id, id))
}
const problem = computed(() => current.value?.status.detail ?? error.value ?? actions.error.value)

/** A small window shows only the icons. */
const narrow = { label: 'max-[60rem]:hidden' }

const dialog = ref<{ kind: Kind; command: ProjectCommand | null } | null>(null)
const add = (kind: Kind): void => void (dialog.value = { kind, command: null })
function closed(saved?: string): void {
  dialog.value = null
  if (saved) selected.value = saved
}
</script>

<template>
  <UEmpty
    v-if="!rows.length"
    class="flex-1"
    variant="naked"
    icon="i-lucide-square-terminal"
    :title="t.empty"
    :description="t.emptyHint"
    :actions="[
      { icon: 'i-lucide-plus', label: t.add.process, onClick: () => add('process') },
      { icon: 'i-lucide-plus', label: t.add.task, color: 'neutral', variant: 'outline', onClick: () => add('task') },
    ]"
  />
  <div
    v-else
    class="flex min-h-0 flex-1"
  >
    <div class="w-80 shrink-0 space-y-5 overflow-y-auto border-r border-default p-3 max-[60rem]:w-60">
      <section
        v-for="g in groups"
        :key="g.kind"
      >
        <header class="mb-1 flex items-center justify-between pl-2">
          <div>
            <h3 class="font-semibold text-highlighted">
              {{ g.title }}
            </h3>
            <p class="text-xs text-muted">
              {{ g.hint }}
            </p>
          </div>
          <UButton
            color="neutral"
            variant="ghost"
            icon="i-lucide-plus"
            :aria-label="t.add[g.kind]"
            @click="add(g.kind)"
          />
        </header>
        <p
          v-if="!g.rows.length"
          class="px-2 py-1.5 text-muted"
        >
          {{ t.none[g.kind] }}
        </p>
        <ul :aria-label="g.title">
          <li
            v-for="r in g.rows"
            :key="r.command.id"
            class="flex items-center rounded-md pr-1"
            :class="r === current ? 'bg-elevated' : 'hover:bg-elevated/50'"
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-1.5 pl-2 text-left outline-primary focus-visible:outline-2"
              :aria-current="r === current"
              :title="r.command.name"
              @click="selected = r.command.id"
            >
              <StateIcon
                :state="r.icon"
                :label="r.note"
              />
              <span class="min-w-0">
                <span class="block truncate font-mono text-xs text-highlighted">{{ r.command.cmd }}</span>
                <span class="block text-xs text-muted">{{ r.note }}</span>
              </span>
            </button>
            <UTooltip :text="r.action">
              <UButton
                color="neutral"
                variant="ghost"
                :icon="r.live ? 'i-lucide-square' : 'i-lucide-play'"
                :aria-label="r.action"
                :disabled="r.status.state === 'stopping'"
                @click="act(r.live ? 'stop' : 'start', r.command.id)"
              />
            </UTooltip>
          </li>
        </ul>
      </section>
    </div>
    <section class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-12 shrink-0 items-center gap-1 px-4">
        <h3 class="min-w-0 flex-1 truncate font-medium text-highlighted">
          {{ t.outputOf(current!.command.name) }}
        </h3>
        <UButton
          v-if="current!.command.serves_http?.hostname && current!.live"
          color="neutral"
          variant="ghost"
          icon="i-lucide-external-link"
          :label="text.overview.open"
          :aria-label="text.overview.open"
          :ui="narrow"
          @click="actions.open(project.id, current!.command.serves_http.hostname)"
        />
        <UButton
          v-if="current!.live && current!.command.kind === 'process'"
          color="neutral"
          variant="ghost"
          icon="i-lucide-rotate-cw"
          :label="text.run.restart"
          :aria-label="text.run.restart"
          :ui="narrow"
          :disabled="current!.status.state === 'stopping'"
          @click="act('restart', current!.command.id)"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-pencil"
          :label="t.edit"
          :aria-label="t.edit"
          :ui="narrow"
          @click="dialog = { kind: current!.command.kind, command: current!.command }"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-eraser"
          :label="t.clear"
          :aria-label="t.clear"
          :ui="narrow"
          @click="output?.clear()"
        />
      </header>
      <p
        v-if="problem"
        class="max-h-24 shrink-0 overflow-y-auto px-4 pb-2 whitespace-pre-line text-error select-text"
        role="alert"
      >
        {{ problem }}
      </p>
      <CommandOutput
        ref="output"
        :key="run"
        :project="project.id"
        :source="`command-${current!.command.id}.log`"
        :label="t.outputOf(current!.command.name)"
      />
    </section>
  </div>
  <CommandDialog
    v-if="dialog"
    v-bind="dialog"
    :project="project"
    @close="closed"
  />
</template>
