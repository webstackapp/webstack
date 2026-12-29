<script setup lang="ts">
// The applications of the user that Webstack opens (APP-32).
import { computed, onUnmounted, shallowRef } from 'vue'
import { CUSTOM, EDITORS, GIT_CLIENTS, TERMINALS, type EditorId, type FoundApps, type GitClientId, type TerminalId } from '@shared/apps'
import type { Settings } from '@shared/settings'
import { call } from '../../api'
import CommitInput from '../../components/CommitInput.vue'
import SettingRow from '../../components/SettingRow.vue'
import { useFieldErrors } from '../../composables'
import { useSettingsStore } from '../../stores/settings'
import { text } from '../../text'

const store = useSettingsStore()
const { save } = useFieldErrors()
const t = text.settings
/** A menu cannot have an empty value. */
const AUTO = 'auto'

const apps = computed(() => store.settings!.apps)
const found = shallowRef<FoundApps>({ editors: [], git_clients: [], terminals: [], terminal: null })
const look = async (): Promise<void> => void (found.value = await call('apps:list'))
void look()
// The user can install an application and come back.
window.addEventListener('focus', look)
onUnmounted(() => window.removeEventListener('focus', look))

/** The applications that are found, and the selected one if it is not there now. */
function options<K extends string>(names: Record<K, string>, installed: K[], selected: K | typeof CUSTOM | null, auto: string): { value: string; label: string }[] {
  const missing = selected !== null && selected !== CUSTOM && !installed.includes(selected) ? [{ value: selected, label: t.appMissing(names[selected]) }] : []
  return [{ value: AUTO, label: auto }, ...installed.map((id) => ({ value: id, label: names[id] })), ...missing, { value: CUSTOM, label: t.customCommand }]
}

const rows = computed(() => {
  const { editors, git_clients, terminals, terminal: automatic } = found.value
  const { editor, git_client, terminal } = apps.value
  return [
    {
      key: 'editor' as const, label: t.editor, hint: t.editorHint, command: 'editor_command' as const, example: t.editorExample,
      options: options<EditorId>(EDITORS, editors, editor, editors[0] ? t.automatic(EDITORS[editors[0]]) : t.noEditor),
    },
    {
      key: 'git_client' as const, label: t.gitClient, hint: t.gitClientHint, command: 'git_client_command' as const, example: t.gitClientExample,
      options: options<GitClientId>(GIT_CLIENTS, git_clients, git_client, t.sameAsEditor),
    },
    {
      key: 'terminal' as const, label: t.terminal, hint: terminal === 'warp' ? t.warpHint : t.terminalHint, command: 'terminal_command' as const, example: t.terminalExample,
      options: options<TerminalId>(TERMINALS, terminals, terminal, automatic ? t.automatic(TERMINALS[automatic]) : t.noTerminal),
    },
  ]
})

const COMMAND_HINTS = { editor: t.editorCommandHint, git_client: t.folderCommandHint, terminal: t.terminalCommandHint }

const set = (patch: Partial<Settings['apps']>, field: string): Promise<boolean> => save(field, store.update({ apps: patch }))
const choose = (key: 'editor' | 'git_client' | 'terminal', value: string): Promise<boolean> => set({ [key]: value === AUTO ? null : value }, key)
</script>

<template>
  <div class="divide-y divide-default">
    <div
      v-for="r in rows"
      :key="r.key"
    >
      <SettingRow
        :name="r.key"
        :label="r.label"
        :hint="r.hint"
      >
        <USelect
          class="w-full"
          :model-value="apps[r.key] ?? AUTO"
          :items="r.options"
          @update:model-value="choose(r.key, $event)"
        />
      </SettingRow>
      <SettingRow
        v-if="apps[r.key] === CUSTOM"
        :name="r.command"
        :label="t.commandOf(r.label)"
        :hint="COMMAND_HINTS[r.key]"
      >
        <CommitInput
          :value="apps[r.command] ?? ''"
          :placeholder="r.example"
          @commit="set({ [r.command]: $event.trim() || null }, r.command)"
        />
      </SettingRow>
    </div>
    <SettingRow
      name="database_client"
      :label="t.databaseClient"
      :hint="t.databaseClientHint"
    >
      <CommitInput
        :value="store.settings!.general.database_client ?? ''"
        :placeholder="t.databaseClientDefault"
        @commit="save('database_client', store.update({ general: { database_client: $event.trim() || null } }))"
      />
    </SettingRow>
  </div>
</template>
