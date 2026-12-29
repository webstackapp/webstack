<script setup lang="ts">
// The licences of the installed builds, and of the libraries in the app (APP-36, NFR-9).
import { computed, ref, shallowRef } from 'vue'
import type { BuildLicences, Library, LicencesView } from '@shared/licences'
import { call, errorOf } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import { text } from '../../text'

defineEmits<{ close: [] }>()
const t = text.licences

const view = shallowRef<LicencesView | null>(null)
const tab = ref<string | number>('builds')
const filter = ref('')
const open = ref<string | null>(null)
const error = ref<string | null>(null)
const tabs = (['builds', 'libraries'] as const).map((value) => ({ value, label: t.tabs[value] }))

call('licences:list').then(
  (v) => (view.value = v),
  (e: Error) => (error.value = text.common.unexpected(e.message)),
)

const keyOf = (l: Library): string => `${l.name} ${l.version}`
const libraries = computed(() => {
  const words = filter.value.trim().toLowerCase()
  return (view.value?.libraries ?? []).filter((l) => `${l.name} ${l.licence}`.toLowerCase().includes(words))
})

async function show(b: BuildLicences): Promise<void> {
  error.value = await errorOf(call('licences:open', b.package, b.version, b.revision))
}
async function showElectron(): Promise<void> {
  error.value = await errorOf(call('licences:electron'))
}
</script>

<template>
  <AppDialog
    wide
    :title="t.title"
    @close="$emit('close')"
  >
    <UTabs
      v-model="tab"
      variant="link"
      :items="tabs"
      :content="false"
    />
    <div
      v-if="view"
      :key="tab"
      class="h-96 overflow-y-auto"
      tabindex="-1"
    >
      <template v-if="tab === 'builds'">
        <p
          v-if="!view.builds.length"
          class="text-muted"
        >
          {{ t.noBuilds }}
        </p>
        <ul class="divide-y divide-default">
          <li
            v-for="b in view.builds"
            :key="`${b.package} ${b.version} ${b.revision}`"
            class="flex items-start gap-4 py-2"
          >
            <div class="min-w-0 flex-1">
              <p class="font-medium text-highlighted">
                {{ b.name }} <span class="font-normal text-muted">{{ b.version }}</span>
              </p>
              <p class="text-xs text-muted select-text">
                {{ b.licences.length ? b.licences.join(', ') : t.unknown }}
              </p>
            </div>
            <UButton
              v-if="b.notices"
              color="neutral"
              variant="outline"
              :label="t.show"
              :aria-label="t.showNamed(`${b.name} ${b.version}`)"
              @click="show(b)"
            />
          </li>
        </ul>
      </template>
      <template v-else>
        <div class="flex items-center gap-2 pb-2">
          <UInput
            v-model="filter"
            class="flex-1"
            icon="i-lucide-search"
            :placeholder="t.filter"
            :aria-label="t.filter"
          />
          <UButton
            color="neutral"
            variant="outline"
            :label="t.electron"
            @click="showElectron"
          />
        </div>
        <ul class="divide-y divide-default">
          <li
            v-for="l in libraries"
            :key="keyOf(l)"
          >
            <button
              type="button"
              class="flex w-full items-center gap-2 py-1.5 text-left -outline-offset-3 outline-primary/25 focus-visible:outline-3"
              :aria-expanded="open === keyOf(l)"
              @click="open = open === keyOf(l) ? null : keyOf(l)"
            >
              <UIcon
                :name="open === keyOf(l) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                class="size-4 shrink-0 text-muted"
              />
              <span class="min-w-0 flex-1 truncate">{{ l.name }} <span class="text-muted">{{ l.version }}</span></span>
              <span
                class="max-w-1/2 truncate text-xs text-muted"
                :title="l.licence ?? undefined"
              >{{ l.licence ?? t.unknown }}</span>
            </button>
            <pre
              v-if="open === keyOf(l) && l.text"
              class="mb-2 max-h-64 overflow-auto rounded-md border border-default bg-muted p-3 font-mono text-xs whitespace-pre-wrap select-text"
              tabindex="0"
              :aria-label="t.showNamed(l.name)"
            >{{ l.text }}</pre>
            <p
              v-else-if="open === keyOf(l)"
              class="mb-2 pl-6 text-xs text-muted"
            >
              {{ t.noText }} <a
                v-if="l.url"
                class="text-primary underline"
                target="_blank"
                :href="l.url"
              >{{ l.url }}</a>
            </p>
          </li>
        </ul>
      </template>
    </div>
    <p
      v-if="error"
      class="text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.close"
        @click="$emit('close')"
      />
    </template>
  </AppDialog>
</template>
