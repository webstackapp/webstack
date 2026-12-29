<script setup lang="ts">
// The config files of the project, and who writes the server config (WEB-30 to WEB-37, EDT-1).
import { computed, ref } from 'vue'
import { isGenerated, type ProjectFileId } from '@shared/config-file'
import type { Project } from '@shared/project'
import { call, errorOf } from '../../../api'
import SettingRow from '../../../components/SettingRow.vue'
import { useFieldErrors } from '../../../composables'
import { useProjectsStore } from '../../../stores/projects'
import { text } from '../../../text'

const props = defineProps<{ project: Project }>()
const projects = useProjectsStore()
const { save } = useFieldErrors()
const t = text.config

const manual = computed(() => props.project.server.manual)
const files = computed((): ProjectFileId[] => {
  const { type } = props.project.server
  return [...(manual.value ? [`${type}/manual.conf` as const] : []), `${type}/server.conf`, `${type}/top.conf`, ...(props.project.php ? ['php/php.ini' as const] : []), `${type}/generated`]
})
const show = (channel: 'config:edit' | 'config:open', file: ProjectFileId): Promise<boolean> => save(file, errorOf(call(channel, props.project.id, file)))

const valid = ref(false)
const checking = ref(false)
function setManual(value: boolean): Promise<boolean> {
  valid.value = false
  return save('manual', projects.setManual(props.project.id, value))
}
/** The project screen shows what is wrong above the tabs (WEB-37). */
async function validate(): Promise<void> {
  valid.value = false
  checking.value = true
  const work = call('projects:validate', props.project.id)
  const checked = await save('check', errorOf(work))
  checking.value = false
  if (!checked) return
  const r = await work
  valid.value = r.ok && r.value === null
}
</script>

<template>
  <div class="divide-y divide-default">
    <SettingRow
      v-for="file in files"
      :key="file"
      :label="t.files[file]"
      :hint="t.hints[file]"
      :name="file"
    >
      <UTooltip
        v-if="!isGenerated(file)"
        :text="t.open"
      >
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-external-link"
          :aria-label="t.openNamed(t.files[file])"
          @click="show('config:open', file)"
        />
      </UTooltip>
      <UButton
        color="neutral"
        variant="outline"
        :icon="isGenerated(file) ? 'i-lucide-eye' : 'i-lucide-pencil'"
        :label="isGenerated(file) ? t.view : t.edit"
        :aria-label="t.editNamed(t.files[file], isGenerated(file))"
        @click="show('config:edit', file)"
      />
    </SettingRow>
    <SettingRow
      name="check"
      :label="t.validate"
      :hint="t.validateHint"
    >
      <span
        v-if="valid"
        class="text-xs text-success"
        role="status"
      >{{ t.valid }}</span>
      <UButton
        color="neutral"
        variant="outline"
        :label="t.validateNow"
        :loading="checking"
        @click="validate"
      />
    </SettingRow>
    <SettingRow
      name="manual"
      :label="t.takeOverTitle"
      :hint="manual ? t.manual : t.takeOverHint"
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="manual ? t.toManaged : t.takeOver"
        @click="setManual(!manual)"
      />
    </SettingRow>
  </div>
</template>
