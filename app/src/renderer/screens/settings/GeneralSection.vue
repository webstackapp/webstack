<script setup lang="ts">
import { computed, onUnmounted } from 'vue'
import SettingRow from '../../components/SettingRow.vue'
import { useFieldErrors } from '../../composables'
import { useIntegrationStore } from '../../stores/integration'
import { useSettingsStore } from '../../stores/settings'
import { text } from '../../text'

const store = useSettingsStore()
const integration = useIntegrationStore()
const { errors, saved, save } = useFieldErrors()
const t = text.settings

const general = computed(() => store.settings!.general)
const themes = (['system', 'light', 'dark'] as const).map((value) => ({ value, label: t.themes[value] }))
const kinds = (['project', 'port', 'download', 'certificate', 'update'] as const).map((kind) => ({ kind, label: t.notificationKinds[kind] }))
const starts = (['marked', 'previous'] as const).map((value) => ({ value, label: t.startProjectsOptions[value] }))

// The user can change it in the system too, and come back.
void integration.readLogin()
window.addEventListener('focus', integration.readLogin)
onUnmounted(() => window.removeEventListener('focus', integration.readLogin))
</script>

<template>
  <SettingRow
    name="theme"
    :label="t.theme"
  >
    <USelect
      class="w-full"
      :model-value="general.theme"
      :items="themes"
      @update:model-value="save('theme', store.update({ general: { theme: $event } }))"
    />
  </SettingRow>
  <SettingRow
    v-if="integration.atLogin !== null"
    name="start_at_login"
    :label="t.startAtLogin"
  >
    <USwitch
      :model-value="integration.atLogin"
      @update:model-value="save('start_at_login', integration.setAtLogin($event))"
    />
  </SettingRow>
  <SettingRow
    name="close_to_tray"
    :label="t.closeToTray"
    :hint="t.closeToTrayHint"
  >
    <USwitch
      :model-value="general.close_to_tray"
      @update:model-value="save('close_to_tray', store.update({ general: { close_to_tray: $event } }))"
    />
  </SettingRow>
  <SettingRow
    name="start_projects"
    :label="t.startProjects"
    :hint="general.start_projects === 'marked' ? t.startProjectsHint : undefined"
  >
    <USelect
      class="w-full"
      :model-value="general.start_projects"
      :items="starts"
      @update:model-value="save('start_projects', store.update({ general: { start_projects: $event } }))"
    />
  </SettingRow>
  <SettingRow
    name="check_updates"
    :label="t.checkUpdates"
    :hint="t.checkUpdatesHint"
  >
    <USwitch
      :model-value="general.check_updates"
      @update:model-value="save('check_updates', store.update({ general: { check_updates: $event } }))"
    />
  </SettingRow>
  <!-- Not a SettingRow, because that gives its label to each check box. -->
  <div
    class="flex items-start gap-6 py-3 max-[60rem]:flex-col max-[60rem]:gap-2"
    role="group"
    aria-labelledby="notifications"
  >
    <div class="min-w-0 flex-1 pt-1 max-[60rem]:pt-0">
      <p
        id="notifications"
        class="font-medium text-highlighted"
      >
        {{ t.notifications }}
        <span
          class="ml-1 text-xs font-normal text-success"
          aria-live="polite"
        >{{ saved === 'notifications' ? text.common.saved : '' }}</span>
      </p>
      <p class="text-xs text-muted">
        {{ t.notificationsHint }}
      </p>
      <p
        v-if="errors.notifications"
        class="mt-1 text-xs text-error"
        role="alert"
      >
        {{ errors.notifications }}
      </p>
    </div>
    <div class="flex w-72 shrink-0 flex-col gap-2 py-1.5 max-[60rem]:w-full">
      <UCheckbox
        v-for="k in kinds"
        :key="k.kind"
        :model-value="store.settings!.notifications[k.kind]"
        :label="k.label"
        @update:model-value="save('notifications', store.update({ notifications: { [k.kind]: $event === true } }))"
      />
    </div>
  </div>
</template>
