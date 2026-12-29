<script setup lang="ts">
// All builds that the app can download.
import { computed, ref } from 'vue'
import { ago } from '@shared/format'
import { isEol } from '@shared/php-lines'
import type { RuntimeLine, RuntimePackage, SystemDependency } from '@shared/runtimes'
import Notice from '../../components/Notice.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import InstallDialog from './InstallDialog.vue'
import RuntimeRow from './RuntimeRow.vue'

const props = defineProps<{ start?: string }>()
const runtimes = useRuntimesStore()
const settings = useSettingsStore()
const system = useSystemStore()
const t = text.runtimes
const error = ref<string | null>(null)
/** What the open dialog asks for. */
const asking = ref<{ name: string; restarts: string[]; needs: string[]; install: () => Promise<string | null> } | null>(null)
const showOld = ref(false)

const catalog = computed(() => runtimes.view.catalog)

type Tab = keyof typeof t.tabs
const tabOf = (p: RuntimePackage): Tab =>
  p.id === 'php' || p.id === 'node' ? p.id : p.kind === 'tool' ? 'tools' : p.kind === 'server' ? 'servers' : 'services'
const tabs = computed(() =>
  (Object.keys(t.tabs) as Tab[]).filter((id) => runtimes.view.packages.some((p) => tabOf(p) === id)).map((value) => ({ value, label: t.tabs[value] })),
)
const chosen = ref<string | null>(props.start ?? null)
const tab = computed(() => (tabs.value.find((x) => x.value === chosen.value) ?? tabs.value[0])?.value)

/** The line of new projects for each package that has one. */
const defaults = computed<Record<string, string | null | undefined>>(() => system.defaults)
const rows = computed(() =>
  runtimes.view.packages
    .filter((p) => tabOf(p) === tab.value)
    .flatMap((pkg) =>
      pkg.lines.map((line) => ({
        key: `${pkg.id}/${line.line}`,
        pkg,
        line,
        eol: line.status === 'eol' || (line.eol !== null && isEol(line.eol)),
        isDefault: pkg.id in defaults.value ? line.line === defaults.value[pkg.id] : null,
      })),
    ),
)
const installed = computed(() => rows.value.filter((r) => r.line.installed))
const available = computed(() => {
  const list = rows.value.filter((r) => !r.line.installed && !r.eol)
  return [...list.filter((r) => r.line.newest), ...list.filter((r) => !r.line.newest)]
})
const old = computed(() => rows.value.filter((r) => !r.line.installed && r.eol))
const lists = computed(() => [
  { title: t.installed, rows: installed.value },
  ...(available.value.length || old.value.length ? [{ title: t.available, rows: showOld.value ? [...available.value, ...old.value] : available.value }] : []),
])

/** System dependencies that stop an installed build. */
const problems = computed(() => runtimes.view.sysdeps.filter((d) => !d.ok && d.needed_by.length > 0))
const installs = (d: SystemDependency): boolean => runtimes.active.some((x) => x.package === d.id)

/** Asks first if projects restart (RT-4), the system needs more software (PLT-4) or the catalog has expired. */
async function install(pkg: RuntimePackage, line: RuntimeLine): Promise<void> {
  const { restarts, needs } = line
  const start = (confirmed: boolean): Promise<string | null> =>
    runtimes.install(pkg.id, line.line, confirmed ? { allow_expired: true, sysdeps: true } : {})
  if (restarts.length || needs.length || catalog.value.expired) {
    asking.value = { name: `${pkg.name} ${line.newest!.version}`, restarts, needs, install: () => start(true) }
  } else error.value = await start(false)
}
function installSysdep({ id, name }: SystemDependency): void {
  asking.value = { name, restarts: [], needs: [name], install: () => runtimes.installSysdep(id, { allow_expired: true }) }
}
async function confirm(): Promise<void> {
  const ask = asking.value
  asking.value = null
  if (ask) error.value = await ask.install()
}
async function uninstall(pkg: RuntimePackage, line: RuntimeLine): Promise<void> {
  error.value = await runtimes.uninstall(pkg.id, line.line)
}
async function setDefault(pkg: string, line: string): Promise<void> {
  error.value = await settings.update({ defaults: pkg === 'node' ? { node_line: line } : { php_line: line } })
}
</script>

<template>
  <ScreenHeader :title="t.title">
    <span class="truncate text-xs text-muted">{{ catalog.fetched_at ? t.checked(ago(catalog.fetched_at)) : t.never }}</span>
    <UButton
      color="neutral"
      variant="outline"
      icon="i-lucide-refresh-cw"
      :label="t.check"
      :loading="catalog.checking"
      @click="runtimes.check"
    />
  </ScreenHeader>
  <div
    v-if="tabs.length"
    class="shrink-0 border-b border-default px-4 max-[60rem]:px-2"
  >
    <UTabs
      variant="link"
      :items="tabs"
      :content="false"
      :model-value="tab"
      :ui="{ list: 'border-0' }"
      @update:model-value="chosen = String($event)"
    />
  </div>
  <div class="min-h-0 flex-1 overflow-y-auto p-6 max-[60rem]:p-4">
    <div class="flex max-w-4xl flex-col gap-5">
      <Notice v-if="error">
        {{ error }}
      </Notice>
      <Notice v-if="catalog.error && !catalog.checking">
        {{ t.checkFailed }} {{ catalog.error }}
      </Notice>
      <Notice v-if="catalog.expired">
        {{ t.expired }}
      </Notice>
      <Notice
        v-for="d in problems"
        :key="d.id"
      >
        {{ d.version && d.minimum ? t.sysdepOld(d.needed_by, d.name, d.version, d.minimum) : t.sysdepMissing(d.needed_by, d.name) }}
        <template #actions>
          <UButton
            color="neutral"
            variant="outline"
            :label="t.install"
            :disabled="installs(d)"
            @click="installSysdep(d)"
          />
        </template>
      </Notice>

      <UEmpty
        v-if="!tabs.length"
        variant="naked"
        icon="i-lucide-package"
        :title="t.empty"
        :description="t.emptyHint"
      />
      <template v-else>
        <section
          v-for="list in lists"
          :key="list.title"
        >
          <h3 class="mb-2 font-semibold text-highlighted">
            {{ list.title }}
          </h3>
          <p
            v-if="list.rows === installed && !installed.length"
            class="text-muted"
          >
            {{ t.noneInstalled }}
          </p>
          <ul
            v-if="list.rows.length"
            class="divide-y divide-default rounded-lg border border-default"
          >
            <RuntimeRow
              v-for="r in list.rows"
              :key="r.key"
              :pkg="r.pkg"
              :line="r.line"
              :eol="r.eol"
              :is-default="r.isDefault"
              @install="install(r.pkg, r.line)"
              @uninstall="uninstall(r.pkg, r.line)"
              @make-default="setDefault(r.pkg.id, r.line.line)"
            />
          </ul>
          <UButton
            v-if="list.title === t.available && old.length"
            class="mt-2"
            color="neutral"
            variant="ghost"
            :icon="showOld ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
            :label="t.old(old.length)"
            :aria-expanded="showOld"
            @click="showOld = !showOld"
          />
        </section>
      </template>
    </div>
  </div>

  <InstallDialog
    v-if="asking"
    :name="asking.name"
    :restarts="asking.restarts"
    :needs="asking.needs"
    :expired="catalog.expired"
    @close="asking = null"
    @confirm="confirm"
  />
</template>
