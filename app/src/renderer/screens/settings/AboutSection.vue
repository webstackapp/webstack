<script setup lang="ts">
import { computed, ref } from 'vue'
import privacyText from '../../../../../docs/privacy.md?raw'
import licenceText from '../../../../../LICENSE?raw'
import SettingRow from '../../components/SettingRow.vue'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import LicencesDialog from './LicencesDialog.vue'
import TextDialog from './TextDialog.vue'

const system = useSystemStore()
const runtimes = useRuntimesStore()
const t = text.settings

const companion = computed(() => (system.companion ? (system.companion.version ?? system.companion.error ?? t.companionMissing) : ''))
const facts = computed(() => [
  { id: 'platform', label: t.platform, value: `${system.app!.platform} ${system.app!.arch}` },
  { id: 'electron', label: t.electron, value: system.app!.versions.electron },
  { id: 'companion', label: t.companion, value: companion.value },
  { id: 'copyright', label: t.copyright, value: text.copyright },
  { id: 'data', label: t.dataFolder, value: system.app!.data_folder },
])

/** The user asked for a check (UPD-1). A failed check at the start is not a problem for the user. */
const asked = ref(false)
const checking = ref(false)
const update = computed(() => runtimes.view.app)
const answer = computed(() => {
  if (update.value) return text.update.available(update.value.version)
  if (!asked.value || checking.value) return undefined
  const { error } = runtimes.view.catalog
  return error === null ? t.noNewVersion : t.checkFailed(error)
})
async function check(): Promise<void> {
  checking.value = true
  await runtimes.check().finally(() => (checking.value = false))
  asked.value = true
}

const licence = ref(false)
const licences = ref(false)
const privacy = ref(false)
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      :label="t.version"
      :hint="answer"
    >
      <span
        class="break-all text-muted select-text"
        data-testid="version"
      >{{ system.app!.version }}</span>
      <UButton
        v-if="update"
        :label="text.update.download"
        :to="update.page"
        target="_blank"
      />
      <UButton
        v-else
        color="neutral"
        variant="outline"
        :label="t.checkVersion"
        :loading="checking"
        @click="check"
      />
    </SettingRow>
    <p
      class="sr-only"
      role="status"
    >
      {{ answer }}
    </p>
    <SettingRow
      v-for="f in facts"
      :key="f.id"
      :label="f.label"
    >
      <span
        class="break-all text-muted select-text"
        :data-testid="f.id"
      >{{ f.value }}</span>
    </SettingRow>
    <SettingRow :label="t.logs">
      <UButton
        color="neutral"
        variant="outline"
        :label="text.logs.title"
        :to="{ name: 'logs' }"
      />
    </SettingRow>
    <SettingRow :label="t.licence">
      <UButton
        color="neutral"
        variant="outline"
        :label="text.licences.show"
        :aria-label="t.showLicence"
        @click="licence = true"
      />
    </SettingRow>
    <SettingRow :label="t.privacy">
      <UButton
        color="neutral"
        variant="outline"
        :label="text.licences.show"
        :aria-label="t.showPrivacy"
        @click="privacy = true"
      />
    </SettingRow>
    <SettingRow
      :label="text.licences.title"
      :hint="t.licencesHint"
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="text.licences.show"
        :aria-label="t.showLicences"
        @click="licences = true"
      />
    </SettingRow>
    <LicencesDialog
      v-if="licences"
      @close="licences = false"
    />
    <TextDialog
      v-if="licence"
      :title="t.licenceTitle"
      :markdown="licenceText"
      @close="licence = false"
    />
    <TextDialog
      v-if="privacy"
      :title="t.privacy"
      :markdown="privacyText"
      @close="privacy = false"
    />
  </div>
</template>
