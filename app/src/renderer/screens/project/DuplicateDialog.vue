<script setup lang="ts">
// A new project for a different folder, with the settings of this one (PRJ-46).
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { checkHostname, hostnameWarnings } from '@shared/hostname'
import { fixedPorts, type Project } from '@shared/project'
import { instanceTitle, isDatabase } from '@shared/service'
import { call } from '../../api'
import AppDialog from '../../components/AppDialog.vue'
import Notice from '../../components/Notice.vue'
import { useProjectsStore } from '../../stores/projects'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'

const props = defineProps<{ project: Project }>()
const emit = defineEmits<{ close: []; done: [] }>()
const router = useRouter()
const projects = useProjectsStore()
const services = useServicesStore()
const t = text.duplicate

const form = reactive({ name: '', root: '', hostname: '' })
// The name sets the folder and the address, until the user changes them.
const own = reactive({ root: false, hostname: false })
const error = ref<string | null>(null)
const busy = ref(false)

let last = 0
async function setName(name: string): Promise<void> {
  form.name = name
  const run = ++last
  const p = await call('projects:propose', { name })
  // A slow answer must not replace a newer one.
  if (run !== last) return
  if (!own.root) form.root = p.root
  if (!own.hostname) form.hostname = p.hostname
}
void setName(t.copyName(props.project.name).slice(0, 100))

function setRoot(root: string): void {
  form.root = root
  own.root = true
}
async function browse(): Promise<void> {
  const folder = await call('dialog:folder', text.folders.project, form.root || undefined)
  if (folder) setRoot(folder)
}

const hostname = computed(() => checkHostname(form.hostname))
const hostnameError = computed(() => (hostname.value.ok || form.hostname === '' ? undefined : hostname.value.reason))
const complete = computed(() => form.name.trim() !== '' && form.root.trim() !== '' && hostname.value.ok)
const databases = computed(() => {
  const all = props.project.services.flatMap(({ instance }) => services.view.instances.find((i) => i.id === instance) ?? [])
  // A project can use a shared service and its own one of the same version.
  return [...new Set(all.filter((i) => isDatabase(i.service)).map(instanceTitle))]
})
/** Redis has no databases with a name, so the projects read the same data. */
const shared = computed(() => props.project.services.some(({ instance }) => services.view.instances.some((i) => i.id === instance && i.service === 'redis' && !i.project)))
const notes = computed(() => [
  ...(hostname.value.ok ? hostnameWarnings(hostname.value.hostname).map((w) => text.hostnames.warnings[w](form.hostname)) : []),
  ...fixedPorts(props.project).map((c) => t.fixedPort(c.name, c.port)),
  ...(shared.value ? [t.shared] : []),
  ...(props.project.env.length ? [t.variables] : []),
])

async function create(): Promise<void> {
  if (!complete.value || busy.value) return
  busy.value = true
  const r = await projects.duplicate(props.project.id, { name: form.name.trim(), root: form.root.trim(), hostname: form.hostname })
  busy.value = false
  if ('error' in r) {
    error.value = r.error
    return
  }
  emit('done')
  await router.push({ name: 'project', params: { id: r.id } })
}
</script>

<template>
  <AppDialog
    :title="t.title(project.name)"
    @close="$emit('close')"
  >
    <form
      id="duplicate"
      class="space-y-3"
      @submit.prevent="create"
    >
      <UFormField :label="text.newProject.name">
        <UInput
          class="w-full"
          maxlength="100"
          autofocus
          :model-value="form.name"
          @update:model-value="setName(String($event))"
        />
      </UFormField>
      <UFormField
        :label="text.newProject.folder"
        :help="t.folderHint"
      >
        <UFieldGroup class="w-full">
          <UInput
            class="w-full"
            spellcheck="false"
            :model-value="form.root"
            @update:model-value="setRoot(String($event))"
          />
          <UButton
            color="neutral"
            variant="outline"
            :label="text.common.browse"
            @click="browse"
          />
        </UFieldGroup>
      </UFormField>
      <UFormField
        :label="text.newProject.address"
        :error="hostnameError"
      >
        <UInput
          v-model="form.hostname"
          class="w-full"
          spellcheck="false"
          @update:model-value="own.hostname = true"
        />
      </UFormField>
    </form>
    <p class="text-xs text-muted">
      {{ t.note }} {{ databases.length ? t.databases(databases) : '' }}
    </p>
    <Notice
      v-for="n in notes"
      :key="n"
    >
      {{ n }}
    </Notice>
    <p
      v-if="error"
      class="whitespace-pre-line text-error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        type="submit"
        form="duplicate"
        :label="t.create"
        :disabled="!complete"
        :loading="busy"
      />
    </template>
  </AppDialog>
</template>
