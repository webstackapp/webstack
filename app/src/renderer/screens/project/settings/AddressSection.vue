<script setup lang="ts">
// Hostnames and HTTPS (DOM-1 to DOM-5, DOM-12, DOM-16, WEB-6).
import { computed, ref } from 'vue'
import { day } from '@shared/format'
import { checkHostname, hostnameWarnings } from '@shared/hostname'
import type { Project } from '@shared/project'
import Notice from '../../../components/Notice.vue'
import SettingList from '../../../components/SettingList.vue'
import SettingRow from '../../../components/SettingRow.vue'
import { useFieldErrors } from '../../../composables'
import { useIntegrationStore } from '../../../stores/integration'
import { useProjectsStore } from '../../../stores/projects'
import { text } from '../../../text'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const integration = useIntegrationStore()
const { errors, save } = useFieldErrors()
const draft = ref('')
const t = text.hostnames

const list = computed(() => props.project.hostnames)
const warnings = computed(() => list.value.flatMap((h) => hostnameWarnings(h).map((w) => t.warnings[w](h))))
const behaviours = (['redirect', 'both', 'off'] as const).map((value) => ({ value, label: t.behaviourOptions[value] }))

const certificate = computed(() => integration.certificates.get(props.project.id))
const reissuing = ref(false)

async function reissue(): Promise<void> {
  reissuing.value = true
  await integration.reissue(props.project.id).finally(() => (reissuing.value = false))
}
const set = (hostnames: string[]): Promise<boolean> => save('hostnames', projects.update(props.project.id, { hostnames }))
const setMode = (hosts_mode: Project['hosts_mode']): Promise<boolean> =>
  save('hosts_mode', projects.update(props.project.id, { hosts_mode }))

async function add(): Promise<void> {
  const r = checkHostname(draft.value)
  if (!r.ok) errors.hostnames = r.reason
  else if (list.value.includes(r.hostname)) errors.hostnames = t.duplicate
  else if (await set([...list.value, r.hostname])) draft.value = ''
}
</script>

<template>
  <SettingList
    name="hostnames"
    :label="t.title"
  >
    <li
      v-for="(h, i) in list"
      :key="h"
      class="flex items-center gap-2 py-1 pr-1.5 pl-3"
    >
      <span class="min-w-0 break-all select-text">{{ h }}</span>
      <UBadge
        v-if="i === 0"
        color="neutral"
        variant="subtle"
        :label="t.primary"
      />
      <span class="flex-1" />
      <UButton
        v-if="i > 0"
        color="neutral"
        variant="ghost"
        :label="t.makePrimary"
        :aria-label="t.makePrimaryNamed(h)"
        @click="set([h, ...list.filter((x) => x !== h)])"
      />
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-trash-2"
        :disabled="list.length === 1"
        :aria-label="t.removeNamed(h)"
        @click="set(list.filter((x) => x !== h))"
      />
    </li>
    <template #add>
      <form
        class="flex gap-2"
        @submit.prevent="add"
      >
        <UInput
          v-model="draft"
          class="flex-1"
          spellcheck="false"
          :placeholder="t.newExample"
          :aria-label="t.new"
        />
        <UButton
          type="submit"
          color="neutral"
          variant="outline"
          :label="text.common.add"
          :disabled="!draft.trim()"
        />
      </form>
    </template>
  </SettingList>
  <Notice
    v-for="w in warnings"
    :key="w"
    class="mb-2"
  >
    {{ w }}
  </Notice>
  <div class="divide-y divide-default">
    <SettingRow
      name="https"
      :label="t.https"
    >
      <USelect
        class="w-full"
        :model-value="project.https"
        :items="behaviours"
        @update:model-value="save('https', projects.update(project.id, { https: $event }))"
      />
    </SettingRow>
    <SettingRow
      v-if="project.https !== 'off'"
      :label="t.certificate"
      :hint="certificate?.not_after ? `${t.validUntil(day(certificate.not_after))}. ${t.renews}` : t.noCertificate"
      :error="certificate?.problem"
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="t.reissue"
        :loading="reissuing"
        @click="reissue"
      />
    </SettingRow>
    <Notice
      v-if="project.https !== 'off' && integration.untrusted"
      class="my-3"
    >
      {{ t.untrusted }}
      <template #actions>
        <UButton
          color="neutral"
          variant="outline"
          :label="text.system.open"
          :to="{ name: 'system' }"
        />
      </template>
    </Notice>
    <SettingRow
      name="hosts_mode"
      :label="t.manageHosts"
      :hint="t.manageHostsNote"
    >
      <USwitch
        :model-value="project.hosts_mode !== 'off'"
        @update:model-value="setMode($event ? 'keep' : 'off')"
      />
    </SettingRow>
    <SettingRow
      v-if="project.hosts_mode !== 'off'"
      :label="t.removeStopped"
      :hint="t.removeStoppedHint"
    >
      <USwitch
        :model-value="project.hosts_mode === 'remove'"
        @update:model-value="setMode($event ? 'remove' : 'keep')"
      />
    </SettingRow>
  </div>
</template>
