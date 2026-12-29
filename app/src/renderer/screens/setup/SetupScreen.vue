<script setup lang="ts">
// First start (APP-20): one list of what Webstack can set up. An item
// that the user does not select shows on the System screen (APP-21).
import { computed, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { bytes } from '@shared/format'
import { VC_RUNTIME_LICENCE } from '@shared/runtimes'
import AppDialog from '../../components/AppDialog.vue'
import DefaultsForm from '../../components/DefaultsForm.vue'
import InstallNeeds from '../../components/InstallNeeds.vue'
import SystemDialogNote from '../../components/SystemDialogNote.vue'
import { useIntegrationStore } from '../../stores/integration'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { useNewProjectStore } from '../../stores/new-project'
import { text } from '../../text'
import DataFolderRow from './DataFolderRow.vue'
import { useFirstRuntimes } from './first-runtimes'

const integration = useIntegrationStore()
const runtimes = useRuntimesStore()
const settings = useSettingsStore()
const system = useSystemStore()
const newProject = useNewProjectStore()
const router = useRouter()
const first = useFirstRuntimes()
const t = text.setup

type Key = 'dependency' | 'hosts' | 'https' | 'runtimes' | 'path'
interface Item {
  key: Key
  icon: string
  title: string
  detail: string
  /** What does not work without it. */
  off: string
  done: boolean
  /** The state is known, so the item can run. */
  ready: boolean
  errors: (string | null | undefined)[]
  /** The user closed the dialog of the system. */
  closed?: boolean | undefined
  /** Why the item is not complete, without an error. */
  note?: string | undefined
  run: () => Promise<unknown>
}

const chosen = reactive<Record<Key, boolean>>({ dependency: true, hosts: true, https: true, runtimes: true, path: false })
// The lines are from a different installation, or something changed them. The step corrects them.
watch(() => integration.path?.state === 'changed', (changed) => changed && (chosen.path = true), { immediate: true })
const failed = reactive<Partial<Record<Key, string | null>>>({})
const working = ref<Key | null>(null)
/** The user pressed "Set up" and all steps had their turn. */
const ran = ref(false)
/** The steps that had their turn. */
const tried = reactive(new Set<Key>())
const changing = ref(false)

const missingDeps = computed(() => runtimes.view.sysdeps.filter((d) => !d.ok))
const installs = computed(() => missingDeps.value.some((d) => runtimes.active.some((x) => x.package === d.id)))
async function installDeps(): Promise<void> {
  // The catalog can be old, but the signature of the vendor protects the file.
  for (const d of missingDeps.value) failed.dependency = await runtimes.installSysdep(d.id, { allow_expired: true })
}

const items = computed(() => {
  const { system: status, trust, path, errors, closed } = integration
  const open = trust?.stores.filter((s) => s.state === 'not-trusted' || s.state === 'needs-certutil') ?? []
  // Without the item for the helper, the setup does the other stores.
  const waiting = open.filter((s) => integration.needsHelper(s.store))
  const trustErrors = [errors.ca, ...(trust?.stores.map((s) => errors[s.store]) ?? [])]
  const list: Item[] = [
    {
      key: 'hosts',
      icon: 'i-lucide-globe',
      title: t.items.hosts,
      detail: [status?.helper?.other_user && t.otherUser, system.accessText.setup].filter(Boolean).join(' '),
      off: t.hostsOff,
      ready: !!status?.helper,
      done: !!status?.helper && !integration.problems.includes('helper'),
      errors: [errors.helper],
      closed: closed.helper,
      run: integration.install,
    },
    {
      key: 'https',
      icon: 'i-lucide-lock',
      title: t.items.https,
      detail: t.https,
      off: t.httpsOff,
      ready: trust !== null,
      // A store that is not trusted keeps the item open, also when another store trusts the CA.
      done: trust !== null && !integration.untrusted && !trustErrors.some(Boolean) && open.length === (chosen.hosts ? 0 : waiting.length),
      note: ran.value && waiting.length ? t.httpsNeeds(t.items.hosts) : undefined,
      errors: trustErrors,
      closed: trust?.stores.some((s) => closed[s.store]),
      run: integration.trustPossible,
    },
    {
      key: 'runtimes',
      icon: 'i-lucide-file-code',
      title: t.items.runtimes(first.names.value),
      detail: !first.lines.value.length ? t.noCatalog : first.done.value ? (missingDeps.value.length ? t.runtimesNeed(t.items.dependency) : t.runtimesDone) : first.busy.value ? t.downloading : t.runtimes(bytes(first.size.value)),
      off: t.runtimesOff,
      ready: first.lines.value.length > 0,
      done: first.done.value || first.busy.value,
      errors: [failed.runtimes],
      // The item of the dependency asks for it, if the user wants it.
      run: async () => (failed.runtimes = await first.install(!missingDeps.value.length)),
    },
    {
      key: 'path',
      icon: 'i-lucide-terminal',
      title: t.items.path,
      detail: t.path[system.app!.platform === 'win32' ? 'windows' : 'unix'],
      off: t.pathOff,
      ready: path !== null,
      done: path?.state === 'on',
      errors: [errors.path],
      run: () => integration.setPath(true),
    },
  ]
  // Only Windows needs more software. The catalog tells this after the start.
  if (runtimes.view.sysdeps.length)
    list.unshift({
      key: 'dependency',
      icon: 'i-lucide-package',
      title: t.items.dependency,
      detail: installs.value ? text.system.dependencies.installing : t.dependency,
      off: t.dependencyOff,
      ready: true,
      done: !missingDeps.value.length,
      errors: [failed.dependency, ...missingDeps.value.map((d) => runtimes.errorOfSysdep(d.id))],
      run: installDeps,
    })
  return list
})
const open = computed(() => items.value.filter((i) => chosen[i.key] && i.ready && !i.done))
const complete = computed(() => ran.value && !open.value.length)

const defaults = computed(() => settings.settings!.defaults)

async function setUp(): Promise<void> {
  for (const key of open.value.map((i) => i.key)) {
    const item = items.value.find((i) => i.key === key)!
    // One step can also complete a later one.
    if (item.done) continue
    working.value = key
    tried.add(key)
    await item.run()
  }
  working.value = null
  ran.value = true
}

async function finish(create: boolean): Promise<void> {
  await settings.update({ general: { setup_done: true } })
  await router.push({ name: 'home' })
  if (create) newProject.open('new')
}
</script>

<template>
  <div class="flex flex-1 items-start justify-center overflow-y-auto p-10 max-[60rem]:p-6">
    <div class="w-full max-w-2xl">
      <h1 class="text-2xl font-semibold text-highlighted">
        {{ t.title }}
      </h1>
      <p class="mt-1 text-muted">
        {{ t.intro }}
      </p>
      <ul class="mt-6 divide-y divide-default rounded-lg border border-default">
        <li
          v-for="i in items"
          :key="i.key"
          class="flex items-start gap-3 p-4"
        >
          <UIcon
            :name="i.icon"
            class="mt-0.5 size-5 shrink-0 text-muted"
          />
          <div class="min-w-0 flex-1 space-y-1">
            <h2 class="font-medium text-highlighted">
              {{ i.title }}
            </h2>
            <p class="text-xs text-muted">
              {{ i.ready || i.key === 'runtimes' ? i.detail : t.unknown }}
            </p>
            <template v-if="!i.done">
              <p
                v-if="i.key === 'hosts' && system.accessText.dialog"
                class="text-xs text-muted"
              >
                {{ system.accessText.dialog }}
              </p>
              <a
                v-if="i.key === 'dependency'"
                :href="VC_RUNTIME_LICENCE"
                target="_blank"
                class="block text-xs text-primary underline"
              >
                {{ text.runtimes.licence }}
              </a>
              <template v-if="i.key === 'runtimes'">
                <USelect
                  v-if="i.ready"
                  class="w-36"
                  :model-value="first.line.value"
                  :items="first.lines.value"
                  :aria-label="text.php.line"
                  @update:model-value="first.chosen.value = $event"
                />
                <UButton
                  v-else
                  color="neutral"
                  variant="outline"
                  :label="text.runtimes.check"
                  :loading="runtimes.view.catalog.checking"
                  @click="runtimes.check"
                />
                <InstallNeeds
                  v-if="!missingDeps.length"
                  class="text-xs text-muted"
                  :needs="first.needs.value"
                />
                <p
                  v-if="runtimes.view.catalog.expired"
                  class="text-xs text-warning"
                >
                  {{ text.runtimes.expired }}
                </p>
              </template>
              <p
                v-if="!chosen[i.key]"
                class="text-xs text-warning"
              >
                {{ i.off }}
              </p>
            </template>
            <p
              v-if="i.closed && !i.done"
              class="text-xs text-warning"
            >
              {{ text.system.dialogClosed }}
            </p>
            <p
              v-if="i.note && !i.done"
              class="text-xs text-warning"
            >
              {{ i.note }}
            </p>
            <p
              v-for="e in new Set(i.errors.filter(Boolean))"
              :key="e!"
              class="text-xs break-words whitespace-pre-line text-error select-text"
              role="alert"
            >
              {{ e }}
            </p>
          </div>
          <UBadge
            v-if="i.done"
            color="success"
            variant="subtle"
            icon="i-lucide-circle-check"
            :label="t.done"
          />
          <UBadge
            v-else-if="working === i.key"
            color="neutral"
            variant="subtle"
            icon="i-lucide-loader"
            :label="t.working"
          />
          <USwitch
            v-else
            v-model="chosen[i.key]"
            :disabled="!i.ready || working !== null"
            :aria-label="i.title"
          />
        </li>
      </ul>
      <div class="mt-3 space-y-1 text-xs text-muted">
        <p>
          {{ t.defaults(defaults.projects_folder, defaults.tld) }}
          <UButton
            variant="link"
            size="xs"
            class="p-0"
            :label="t.change"
            @click="changing = true"
          />
        </p>
        <DataFolderRow :open="!ran && working === null" />
      </div>
      <!-- A small window also shows the buttons. They cover the padding of the screen too. -->
      <div class="sticky -bottom-10 mt-3 max-[60rem]:-bottom-6 flex justify-end gap-2 bg-default py-3">
        <UButton
          color="neutral"
          variant="ghost"
          :label="complete ? text.common.close : t.later"
          :disabled="working !== null"
          @click="finish(false)"
        />
        <UButton
          v-if="complete || !open.length"
          :label="t.create"
          @click="finish(true)"
        />
        <UButton
          v-else
          :label="open.some((i) => tried.has(i.key)) ? t.retry : t.start"
          :loading="working !== null"
          @click="setUp"
        />
      </div>
    </div>
    <SystemDialogNote />
    <AppDialog
      v-if="changing"
      wide
      :title="t.defaultsTitle"
      @close="changing = false"
    >
      <DefaultsForm />
      <template #footer>
        <UButton
          :label="text.common.close"
          @click="changing = false"
        />
      </template>
    </AppDialog>
  </div>
</template>
