<script setup lang="ts">
// The window that shows while the app moves its data folder (DATA-4).
import { onUnmounted, shallowRef } from 'vue'
import type { MoveView } from '@shared/storage'
import { call } from '../api'
import { text } from '../text'

const t = text.move
const view = shallowRef<MoveView | null>(null)

onUnmounted(window.webstack.on('move:change', (v) => (view.value = v)))
void call('move:get').then((v) => (view.value ??= v))
</script>

<template>
  <main
    v-if="view"
    class="flex h-screen flex-col gap-3 p-5 text-sm"
  >
    <h1 class="text-base font-semibold text-highlighted">
      {{ view.state === 'failed' ? t.failedTitle : t.title }}
    </h1>
    <template v-if="view.state === 'failed'">
      <p
        class="min-h-0 overflow-y-auto break-words text-error select-text"
        role="alert"
      >
        {{ view.error }}
      </p>
      <p>{{ t.safe }}</p>
    </template>
    <template v-else>
      <p class="break-all text-muted select-text">
        {{ view.to }}
      </p>
      <UProgress
        :model-value="view.state === 'stops' ? null : view.percent"
        :aria-label="t.title"
      />
      <p>{{ view.state === 'stops' ? t.stops : t.copy }}</p>
    </template>
    <div class="mt-auto flex shrink-0 justify-end gap-2">
      <template v-if="view.state === 'failed'">
        <UButton
          color="neutral"
          variant="outline"
          :label="t.keep"
          @click="call('move:cancel')"
        />
        <UButton
          :label="t.retry"
          @click="call('move:retry')"
        />
      </template>
      <UButton
        v-else
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        :disabled="view.state === 'stops'"
        @click="call('move:cancel')"
      />
    </div>
  </main>
</template>
