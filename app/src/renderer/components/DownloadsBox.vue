<script setup lang="ts">
// The downloads in the sidebar: a box with the progress, and a panel with each download.
import { computed, ref } from 'vue'
import type { Download } from '@shared/runtimes'
import { bytes, percent } from '@shared/format'
import { useRuntimesStore } from '../stores/runtimes'
import { text } from '../text'

const runtimes = useRuntimesStore()
const open = ref(false)
const error = ref<string | null>(null)
const t = text.downloads

function state(d: Download): string {
  if (d.state !== 'running') return t.states[d.state]
  if (d.phase !== 'download') return t.phases[d.phase]
  return t.progress(percent(d.bytes, d.total), bytes(d.bytes), bytes(d.total))
}

const panel = { side: 'right', align: 'end', 'aria-label': t.title } as const
const first = computed(() => runtimes.active[0])
const label = computed(() => {
  const n = runtimes.active.length
  if (!first.value) return runtimes.failed.length ? t.failedCount(runtimes.failed.length) : t.title
  return n === 1 ? `${first.value.name} ${first.value.version}` : t.running(n)
})
/** All active downloads together. */
const total = computed(() => {
  const sum = (key: 'bytes' | 'total'): number => runtimes.active.reduce((n, d) => n + d[key], 0)
  return percent(sum('bytes'), sum('total'))
})
</script>

<template>
  <!-- An open panel stays when the last download ends, so the user sees the result. -->
  <UPopover
    v-if="open || runtimes.active.length || runtimes.failed.length"
    v-model:open="open"
    :content="panel"
  >
    <UButton
      color="neutral"
      variant="outline"
      class="block w-full px-2.5 py-2 text-left text-xs font-normal"
      :aria-label="`${t.title}: ${label}`"
    >
      <span class="flex items-center gap-1.5">
        <UIcon
          :name="first ? 'i-lucide-download' : 'i-lucide-triangle-alert'"
          class="size-3.5 shrink-0"
          :class="{ 'text-error': !first && runtimes.failed.length }"
        />
        <span class="flex-1 truncate">{{ label }}</span>
        <span
          v-if="first"
          class="text-muted"
        >{{ total }}%</span>
      </span>
      <UProgress
        v-if="first"
        as="span"
        class="mt-1.5"
        size="xs"
        aria-hidden="true"
        :model-value="total"
      />
    </UButton>
    <template #content>
      <div class="flex max-h-[70vh] w-[26rem] flex-col gap-3 overflow-y-auto p-4 text-sm">
        <h2 class="font-semibold text-highlighted">
          {{ t.title }}
        </h2>
        <p
          v-if="!runtimes.downloads.length"
          class="text-muted"
        >
          {{ t.empty }}
        </p>
        <ul class="flex flex-col gap-3">
          <li
            v-for="d in runtimes.downloads"
            :key="d.id"
            class="flex items-start gap-3"
          >
            <div class="min-w-0 flex-1">
              <div class="flex justify-between gap-3">
                <span class="font-medium">{{ d.name }} {{ d.version }}</span>
                <span :class="d.state === 'failed' ? 'text-error' : 'text-muted'">{{ state(d) }}</span>
              </div>
              <UProgress
                v-if="d.state === 'running'"
                class="mt-1.5"
                size="xs"
                :aria-label="`${d.name} ${d.version}`"
                :model-value="percent(d.bytes, d.total)"
              />
              <p
                v-if="d.error"
                class="break-words text-error select-text"
              >
                {{ d.error }}
              </p>
            </div>
            <UButton
              v-if="d.state === 'waiting' || (d.state === 'running' && d.phase !== 'install')"
              color="neutral"
              variant="outline"
              :label="text.common.cancel"
              @click="runtimes.cancel(d.id)"
            />
            <UButton
              v-else-if="d.state === 'failed'"
              color="neutral"
              variant="outline"
              :label="t.retry"
              @click="runtimes.retry(d.id).then((e) => (error = e))"
            />
          </li>
        </ul>
        <p
          v-if="error"
          class="text-error"
          role="alert"
        >
          {{ error }}
        </p>
        <UButton
          v-if="runtimes.downloads.length > runtimes.active.length"
          color="neutral"
          variant="outline"
          class="self-end"
          :label="t.clear"
          @click="runtimes.clear"
        />
      </div>
    </template>
  </UPopover>
</template>
