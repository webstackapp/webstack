<script setup lang="ts">
// How a program connects to a service, with copy buttons (SVC-23, SVC-41, SVC-50).
import { computed, ref } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { databaseUrl, envLines, wordpressDefines, type Connection } from '@shared/service'
import { useCopy } from '../composables'
import { text } from '../text'

const props = defineProps<{ connection: Connection; socket: string | null }>()
const t = text.services
const { copied, copy } = useCopy()
const visible = ref(false)

const fields = computed(() => {
  const { host, port, database, user, password } = props.connection
  const all = { host, port: String(port), database, user, password }
  return (Object.keys(all) as (keyof typeof all)[]).flatMap((id) => (all[id] === null ? [] : [{ id, label: t.fields[id], value: all[id] }]))
})
const isDatabase = computed(() => props.connection.database !== null)
const more = computed<DropdownMenuItem[]>(() => {
  const defines = wordpressDefines(props.connection)
  const item = (label: string, value: string): DropdownMenuItem => ({ label, icon: 'i-lucide-copy', onSelect: () => void copy('more', value) })
  return [
    item(t.copyUrl, `DATABASE_URL=${databaseUrl(props.connection)}\n`),
    ...(defines === null ? [] : [item(t.copyWordpress, defines)]),
    ...(props.socket === null ? [] : [item(t.copySocket, props.socket)]),
  ]
})
</script>

<template>
  <div class="flex flex-col gap-3">
    <dl class="flex flex-wrap gap-x-6 gap-y-2 rounded-md bg-elevated/50 px-3 py-2">
      <div
        v-for="f in fields"
        :key="f.id"
        class="min-w-0"
      >
        <dt class="text-xs text-muted">
          {{ f.label }}
        </dt>
        <dd class="flex items-center font-mono text-xs select-text">
          <span class="min-w-0 break-all">{{ f.id === 'password' && !visible ? '••••••••' : f.value }}</span>
          <UButton
            v-if="f.id === 'password'"
            size="xs"
            color="neutral"
            variant="ghost"
            :icon="visible ? 'i-lucide-eye-off' : 'i-lucide-eye'"
            :aria-label="visible ? t.hide : t.show"
            @click="visible = !visible"
          />
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            :icon="copied === f.id ? 'i-lucide-check' : 'i-lucide-copy'"
            :aria-label="copied === f.id ? t.copied : t.copyNamed(f.label)"
            @click="copy(f.id, f.value)"
          />
        </dd>
      </div>
    </dl>
    <div class="flex flex-wrap items-center gap-2">
      <UFieldGroup>
        <UButton
          color="neutral"
          variant="outline"
          :icon="copied === 'env' ? 'i-lucide-check' : 'i-lucide-copy'"
          :label="copied === 'env' ? t.copied : t.copyEnv"
          @click="copy('env', envLines(connection))"
        />
        <UDropdownMenu
          v-if="isDatabase"
          :items="more"
          :content="{ align: 'end' }"
        >
          <UButton
            color="neutral"
            variant="outline"
            :icon="copied === 'more' ? 'i-lucide-check' : 'i-lucide-chevron-down'"
            :aria-label="copied === 'more' ? t.copied : text.common.more"
          />
        </UDropdownMenu>
      </UFieldGroup>
      <slot />
    </div>
  </div>
</template>
