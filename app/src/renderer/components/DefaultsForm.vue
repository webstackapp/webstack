<script setup lang="ts">
// Defaults for new projects (APP-31). Each field saves when it changes.
import { computed } from 'vue'
import type { Settings } from '@shared/settings'
import { PACKAGE_MANAGERS } from '@shared/tools'
import { call } from '../api'
import { useFieldErrors } from '../composables'
import { useSettingsStore } from '../stores/settings'
import { useSystemStore } from '../stores/system'
import { text } from '../text'
import CommitInput from './CommitInput.vue'
import SettingRow from './SettingRow.vue'

const store = useSettingsStore()
const system = useSystemStore()
const { save } = useFieldErrors()
const t = text.settings
/** A menu cannot have an empty value. */
const NEWEST = 'newest'

const defaults = computed(() => store.settings!.defaults)
const set = (patch: Partial<Settings['defaults']>): Promise<boolean> => save(Object.keys(patch)[0]!, store.update({ defaults: patch }))
const servers = (['nginx', 'apache'] as const).map((value) => ({ value, label: text.server[value] }))
const phpLines = computed(() => [{ value: NEWEST, label: t.newest }, ...system.phpOptions])
const nodeLines = computed(() => [{ value: NEWEST, label: t.newest }, ...system.nodeOptions])
const managers = PACKAGE_MANAGERS.map((value) => ({ value, label: text.packageManagers[value] }))

async function browse(): Promise<void> {
  const folder = await call('dialog:folder', text.folders.projects, defaults.value.projects_folder ?? undefined)
  if (folder) await set({ projects_folder: folder })
}
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      name="projects_folder"
      :label="t.projectsFolder"
    >
      <UFieldGroup class="w-full">
        <CommitInput
          :value="defaults.projects_folder ?? ''"
          :placeholder="t.projectsFolderDefault"
          @commit="set({ projects_folder: $event.trim() || null })"
        />
        <UButton
          color="neutral"
          variant="outline"
          :label="text.common.browse"
          @click="browse"
        />
      </UFieldGroup>
    </SettingRow>
    <SettingRow
      name="tld"
      :label="t.tld"
      :hint="t.tldHint"
    >
      <CommitInput
        :value="defaults.tld"
        @commit="set({ tld: $event.trim().replace(/^\./, '') })"
      />
    </SettingRow>
    <SettingRow
      name="php_line"
      :label="t.phpLine"
    >
      <USelect
        class="w-full"
        :model-value="defaults.php_line ?? NEWEST"
        :items="phpLines"
        @update:model-value="set({ php_line: $event === NEWEST ? null : $event })"
      />
    </SettingRow>
    <SettingRow
      name="node_line"
      :label="t.nodeLine"
    >
      <USelect
        class="w-full"
        :model-value="defaults.node_line ?? NEWEST"
        :items="nodeLines"
        @update:model-value="set({ node_line: $event === NEWEST ? null : $event })"
      />
    </SettingRow>
    <SettingRow
      name="package_manager"
      :label="t.packageManager"
      :hint="t.packageManagerHint"
    >
      <USelect
        class="w-full"
        :model-value="defaults.package_manager"
        :items="managers"
        @update:model-value="set({ package_manager: $event })"
      />
    </SettingRow>
    <SettingRow
      name="server"
      :label="t.server"
    >
      <USelect
        class="w-full"
        :model-value="defaults.server"
        :items="servers"
        @update:model-value="set({ server: $event })"
      />
    </SettingRow>
    <SettingRow
      name="https"
      :label="t.https"
    >
      <USwitch
        :model-value="defaults.https"
        @update:model-value="set({ https: $event })"
      />
    </SettingRow>
    <SettingRow
      name="hosts_file"
      :label="t.hostsFile"
      :hint="store.settings!.network.hosts_file ? undefined : t.hostsFileNote"
    >
      <USwitch
        :model-value="store.settings!.network.hosts_file"
        @update:model-value="save('hosts_file', store.update({ network: { hosts_file: $event } }))"
      />
    </SettingRow>
  </div>
</template>
