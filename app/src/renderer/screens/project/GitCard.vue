<script setup lang="ts">
// The Git repository of the project (GIT-1 and GIT-4 to GIT-8).
import { computed, onUnmounted, ref } from 'vue'
import type { GitAction } from '@shared/git'
import { call, errorOf } from '../../api'
import GitMissing from '../../components/GitMissing.vue'
import GitOutput from '../../components/GitOutput.vue'
import { useProjectActions } from '../../composables'
import { useGitStore } from '../../stores/git'
import { text } from '../../text'

/** A large repository gets more time between two reads. */
const REFRESH_MS = 10_000
const READ_SHARE = 20

const props = defineProps<{ project: string }>()
const git = useGitStore()
const actions = useProjectActions()
const error = ref<string | null>(null)
const t = text.git

const state = computed(() => git.stateOf(props.project))
const busy = computed(() => state.value?.run?.state === 'running')
const facts = computed(() => {
  const s = state.value
  if (!s || s.problem) return []
  return [
    t.changes(s.changes),
    ...(s.branch === null || (!s.commit && !s.upstream)
      ? []
      : s.upstream === null
        ? [t.noUpstream]
        : s.ahead === null
          ? [t.upstreamGone(s.upstream)]
          : s.ahead || s.behind
            ? [s.ahead ? t.ahead(s.ahead) : '', s.behind ? t.behind(s.behind) : ''].filter(Boolean)
            : [t.upToDate(s.upstream)]),
  ]
})
const names = Object.keys(t.actions) as GitAction[]

// The user can change files in an editor while the project shows.
let timer: number | undefined
function later(ms: number): void {
  timer = window.setTimeout(async () => {
    const start = performance.now()
    if (document.visibilityState === 'visible') await call('git:refresh', props.project)
    if (timer !== undefined) later(Math.max(REFRESH_MS, READ_SHARE * (performance.now() - start)))
  }, ms)
}
later(REFRESH_MS)
onUnmounted(() => {
  clearTimeout(timer)
  timer = undefined
})

async function run(work: () => ReturnType<typeof call<'git:run' | 'git:terminal' | 'git:open-remote'>>): Promise<void> {
  error.value = await errorOf(work())
}
async function openClient(): Promise<void> {
  await actions.openIn('git-client', props.project)
  error.value = actions.error.value
}
</script>

<template>
  <UCard
    v-if="state || !git.view.installed"
    as="section"
    :ui="{ header: 'px-4 py-2.5 sm:px-4', body: 'space-y-2 px-4 py-3 sm:px-4 sm:py-3' }"
  >
    <template #header>
      <h3 class="font-semibold text-highlighted">
        {{ t.title }}
      </h3>
    </template>
    <GitMissing v-if="!state" />
    <template v-else>
      <template v-if="state.problem">
        <p class="text-warning">
          {{ t.problem }}
        </p>
        <p class="text-xs break-words whitespace-pre-line text-muted select-text">
          {{ state.problem }}
        </p>
      </template>
      <template v-else>
        <p class="flex items-center gap-1.5 font-medium">
          <UIcon
            class="size-4 shrink-0"
            :name="state.branch === null ? 'i-lucide-git-commit-horizontal' : 'i-lucide-git-branch'"
          />
          <span class="min-w-0 break-all select-text">{{ state.branch ?? (state.commit ? t.detached(state.commit) : t.noCommit) }}</span>
        </p>
        <p class="text-muted">
          {{ facts.map((f) => `${f}.`).join(' ') }}
        </p>
        <p
          v-if="state.remote"
          class="flex items-center gap-1.5 text-xs text-muted"
        >
          <span class="min-w-0 break-all select-text">{{ state.remote.name }}: {{ state.remote.url }}</span>
          <UTooltip
            v-if="state.remote.web"
            :text="t.openRemote"
          >
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-external-link"
              :aria-label="t.openRemote"
              @click="run(() => call('git:open-remote', project))"
            />
          </UTooltip>
        </p>
      </template>
      <div class="flex flex-wrap gap-2 pt-1">
        <template v-if="state.remote">
          <UButton
            v-for="name in names"
            :key="name"
            size="sm"
            color="neutral"
            variant="outline"
            :label="t.actions[name]"
            :disabled="busy"
            :loading="busy && state.run?.action === name"
            @click="run(() => call('git:run', project, name))"
          />
        </template>
        <UButton
          size="sm"
          color="neutral"
          variant="outline"
          :label="t.client"
          @click="openClient"
        />
      </div>
      <GitOutput
        v-if="state.run"
        class="pt-1"
        :run="state.run"
        @cancel="call('git:cancel', project)"
        @terminal="run(() => call('git:terminal', project))"
      />
      <p
        v-if="error"
        class="text-error"
        role="alert"
      >
        {{ error }}
      </p>
    </template>
  </UCard>
</template>
