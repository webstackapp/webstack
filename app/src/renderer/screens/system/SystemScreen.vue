<script setup lang="ts">
// The state of the system: first the problems, then each change with its
// state and its actions (APP-34). Each problem shows one time.
import { computed, onMounted, ref } from 'vue'
import { day } from '@shared/format'
import type { AppCheck } from '@shared/diagnostics'
import { otherPorts } from '@shared/system'
import GitMissing from '../../components/GitMissing.vue'
import Notice from '../../components/Notice.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import StatusRow from '../../components/StatusRow.vue'
import SystemDialogNote from '../../components/SystemDialogNote.vue'
import SystemDependencies from '../../components/SystemDependencies.vue'
import TrustStores from '../../components/TrustStores.vue'
import { useIntegrationStore } from '../../stores/integration'
import { useRunsStore } from '../../stores/runs'
import { useRuntimesStore } from '../../stores/runtimes'
import { useSettingsStore } from '../../stores/settings'
import { useSystemStore } from '../../stores/system'
import { text } from '../../text'
import DiagnosticsDialog from './DiagnosticsDialog.vue'
import RemoveAllDialog from './RemoveAllDialog.vue'

const integration = useIntegrationStore()
const runs = useRunsStore()
const runtimes = useRuntimesStore()
const settings = useSettingsStore()
const app = useSystemStore()
const t = text.system
const checking = ref(false)
/** What the user wants to remove. */
const removing = ref<'all' | 'helper' | null>(null)
const exporting = ref(false)

const access = computed(() => app.accessText)
const network = computed(() => settings.settings!.network)
const helper = computed(() => integration.system?.helper ?? null)
const hosts = computed(() => integration.system?.hosts ?? null)
/** SYS-5 */
const reduced = computed(() => helper.value?.installed === false && integration.problems.includes('helper'))

const helperRow = computed(() => {
  const h = helper.value
  if (!h) return { mark: 'off', detail: t.unknown } as const
  if (!h.installed) return { mark: reduced.value ? 'bad' : 'off', detail: access.value.missing } as const
  if (h.other_user) return { mark: 'bad', detail: access.value.otherUser } as const
  if (!h.responding) return { mark: 'bad', detail: [access.value.silent, h.detail].filter(Boolean).join('. ') } as const
  if (h.outdated) return { mark: 'bad', detail: access.value.outdated } as const
  return { mark: 'ok', detail: access.value.ok } as const
})
const hostsRow = computed(() => {
  const h = hosts.value
  if (!h) return { mark: 'off', detail: t.unknown } as const
  // Without projects, the file has all hostnames, but it cannot get new ones.
  if (h.state === 'ok' && reduced.value) return { mark: 'off', detail: access.value.denied } as const
  const detail = [h.state === 'denied' ? access.value.denied : t.hosts[h.state], h.missing.length ? t.hosts.missing(h.missing) : null, h.detail].filter(Boolean).join('\n')
  return { mark: h.state === 'ok' ? 'ok' : h.state === 'off' ? 'off' : 'bad', detail } as const
})
const portsRow = computed(() => {
  const { state, http, https, detail } = runs.router
  const other = app.app?.platform === 'win32' ? t.ports.reserved : t.ports.other
  if (state === 'failed') return { mark: 'bad', detail: detail ?? text.router.states.failed } as const
  if (state !== 'running') return { mark: 'off', detail: text.router.states[state] } as const
  const bad = otherPorts({ router: runs.router, network: network.value })
  return { mark: bad ? 'bad' : 'ok', detail: bad ? other(http!, https!) : t.ports.ok } as const
})
const pathRow = computed(() => {
  const p = integration.path
  if (!p) return { mark: 'off', detail: t.unknown } as const
  return p.state === 'off' ? ({ mark: 'off', detail: t.path.off } as const) : ({ mark: 'ok', detail: t.path.on(p.files) } as const)
})
const checks = computed(() => integration.checks)
const appRow = ({ state, name }: AppCheck) =>
  state === 'found' ? ({ mark: 'ok', detail: name ?? t.checks.custom } as const) : ({ mark: 'off', detail: state === 'missing' ? t.checks.missing(name!) : t.checks.none } as const)
/** The app changed something that "Remove all" can undo. */
const changed = computed(() => helper.value?.installed || integration.atLogin || (integration.path && integration.path.state !== 'off') || integration.trust?.stores.some((s) => s.state === 'trusted' || s.earlier))
const partly = computed(() => integration.trust?.stores.some((s) => s.state === 'not-trusted' || s.state === 'needs-certutil') ?? false)
const ca = computed(() => integration.trust?.ca ?? null)

/** An open problem has its own notice, so its row does not show. */
const open = computed(() => new Set(integration.problems))
const portsProblem = computed(() => open.value.has('ports') || runs.router.state === 'failed')

async function check(): Promise<void> {
  checking.value = true
  await Promise.all([integration.refresh(), runtimes.view.sysdeps.length ? runtimes.check() : null]).finally(() => (checking.value = false))
}
async function setHosts(on: boolean): Promise<void> {
  integration.errors.hosts = await settings.update({ network: { hosts_file: on } })
  await check()
}
onMounted(check)
</script>

<template>
  <ScreenHeader :title="t.title">
    <UButton
      color="neutral"
      variant="outline"
      icon="i-lucide-refresh-cw"
      :label="t.check"
      :loading="checking"
      @click="check"
    />
  </ScreenHeader>
  <div class="min-h-0 flex-1 overflow-y-auto p-6 max-[60rem]:p-4">
    <div class="flex max-w-4xl flex-col gap-6">
      <section
        v-if="open.size"
        class="flex flex-col gap-2"
      >
        <h3 class="font-semibold text-highlighted">
          {{ t.attention }}
        </h3>
        <Notice
          v-if="open.has('helper')"
          :title="reduced ? access.problem : access.name"
        >
          {{ reduced ? t.reduced(otherPorts({ router: runs.router, network }) ? runs.ports : null) : helperRow.detail }}
          <p v-if="access.dialog">
            {{ access.dialog }}
          </p>
          <p
            v-if="integration.errors.helper"
            class="text-error"
            role="alert"
          >
            {{ integration.errors.helper }}
          </p>
          <template
            v-if="helper"
            #actions
          >
            <UButton
              :label="!helper.installed ? access.install : helper.outdated ? access.update : t.repair"
              :disabled="integration.busy"
              @click="integration.install"
            />
          </template>
        </Notice>
        <Notice
          v-if="open.has('hosts')"
          :title="t.problems.hosts"
        >
          {{ hostsRow.detail }}
          <template #actions>
            <UButton
              color="neutral"
              variant="ghost"
              :label="t.hosts.turnOff"
              @click="setHosts(false)"
            />
            <UButton
              :label="t.repair"
              @click="integration.repair"
            />
          </template>
        </Notice>
        <Notice
          v-if="open.has('ports')"
          :title="t.problems.ports"
        >
          {{ portsRow.detail }}
          <template #actions>
            <UButton
              color="neutral"
              variant="ghost"
              :label="t.ports.settings"
              :to="{ name: 'settings', params: { section: 'network' } }"
            />
            <UButton
              :label="text.router.retry"
              @click="runs.restartRouter"
            />
          </template>
        </Notice>
        <Notice
          v-if="open.has('ca')"
          :title="t.problems.ca"
        >
          {{ t.caDetail }}
          <template #actions>
            <UButton
              :label="t.trustAll"
              :disabled="integration.busy"
              @click="integration.trustAll"
            />
          </template>
        </Notice>
        <Notice
          v-if="open.has('path')"
          :title="t.problems.path"
        >
          <span class="break-words whitespace-pre-line select-text">{{ t.path.problem(app.app!.platform, integration.path!) }}</span>
          <p
            v-if="integration.errors.path"
            class="text-error"
            role="alert"
          >
            {{ integration.errors.path }}
          </p>
          <template #actions>
            <UButton
              color="neutral"
              variant="ghost"
              :label="t.path.turnOff"
              :disabled="integration.busy"
              @click="integration.setPath(false)"
            />
            <UButton
              v-if="integration.path!.state === 'changed'"
              :label="t.repair"
              :disabled="integration.busy"
              @click="integration.setPath(true)"
            />
          </template>
        </Notice>
        <Notice
          v-if="open.has('leftovers')"
          :title="t.problems.leftovers"
        >
          {{ t.checks.leftovers(checks!.leftovers!) }}
          <p
            v-if="integration.errors.leftovers"
            class="text-error"
            role="alert"
          >
            {{ integration.errors.leftovers }}
          </p>
          <template #actions>
            <UButton
              :label="t.checks.stop"
              :disabled="integration.busy"
              @click="integration.stopLeftovers"
            />
          </template>
        </Notice>
        <template v-if="open.has('dependency')">
          <Notice :title="t.problems.dependency">
            {{ text.setup.dependency }}
          </Notice>
          <SystemDependencies />
        </template>
      </section>
      <!-- The notice above all screens says why the router failed. -->
      <p
        v-else-if="runs.router.state !== 'failed'"
        class="flex items-center gap-2"
      >
        <UIcon
          name="i-lucide-circle-check"
          class="size-4 text-success"
        />
        {{ partly ? t.worksPartly : t.works }}
      </p>

      <section v-if="!open.has('helper') || !open.has('hosts') || !portsProblem">
        <h3 class="mb-2 font-semibold text-highlighted">
          {{ t.changes }}
        </h3>
        <ul class="divide-y divide-default rounded-lg border border-default">
          <StatusRow
            v-if="!open.has('helper')"
            :mark="helperRow.mark"
            :detail="helperRow.detail"
            :label="access.name"
            :error="integration.errors.helper"
          >
            <UButton
              v-if="helper && !helper.installed"
              color="neutral"
              variant="outline"
              :label="access.install"
              :disabled="integration.busy"
              @click="integration.install"
            />
            <UButton
              v-else-if="helper"
              color="neutral"
              variant="ghost"
              :label="text.common.remove"
              :aria-label="access.remove"
              :disabled="integration.busy"
              @click="removing = 'helper'"
            />
          </StatusRow>
          <StatusRow
            v-if="!open.has('hosts')"
            v-bind="hostsRow"
            :label="t.hosts.name"
            :error="integration.errors.hosts"
          >
            <UButton
              v-if="hosts"
              color="neutral"
              variant="ghost"
              :label="network.hosts_file ? t.hosts.turnOff : t.hosts.turnOn"
              @click="setHosts(!network.hosts_file)"
            />
          </StatusRow>
          <StatusRow
            v-if="!portsProblem"
            v-bind="portsRow"
            :label="t.ports.name(network.http_port, network.https_port)"
          />
          <StatusRow
            v-if="!open.has('path')"
            v-bind="pathRow"
            :label="t.path.name"
            :error="integration.errors.path"
          >
            <UButton
              v-if="integration.path"
              color="neutral"
              :variant="integration.path.state === 'off' ? 'outline' : 'ghost'"
              :label="integration.path.state === 'off' ? t.path.turnOn : t.path.turnOff"
              :aria-label="integration.path.state === 'off' ? t.path.turnOnNamed : t.path.turnOffNamed"
              :disabled="integration.busy"
              @click="integration.setPath(integration.path.state === 'off')"
            />
          </StatusRow>
          <StatusRow
            v-for="d in open.has('dependency') ? [] : runtimes.view.sysdeps"
            :key="d.id"
            mark="ok"
            :label="d.name"
            :detail="t.dependencies.version(d.version ?? '')"
          />
        </ul>
      </section>

      <section>
        <h3 class="mb-2 font-semibold text-highlighted">
          {{ t.trustTitle }}
        </h3>
        <TrustStores>
          <StatusRow
            :mark="ca ? 'ok' : 'off'"
            :label="t.ca.name"
            :detail="ca ? t.ca.created(day(ca.not_before)) : t.ca.none"
            :error="integration.errors.ca"
          >
            <UButton
              v-if="ca"
              color="neutral"
              variant="ghost"
              :label="t.ca.export"
              @click="integration.exportCa"
            />
          </StatusRow>
        </TrustStores>
      </section>

      <section v-if="checks">
        <h3 class="mb-2 font-semibold text-highlighted">
          {{ t.checks.title }}
        </h3>
        <ul class="divide-y divide-default rounded-lg border border-default">
          <StatusRow
            :mark="checks.git ? 'ok' : 'off'"
            :label="text.git.title"
            :detail="checks.git ? `${checks.git.version}, ${checks.git.path}` : undefined"
          >
            <GitMissing v-if="!checks.git" />
          </StatusRow>
          <StatusRow
            v-for="key in (['editor', 'terminal'] as const)"
            :key="key"
            v-bind="appRow(checks[key])"
            :label="t.checks[key]"
          >
            <UButton
              v-if="checks[key].state !== 'found'"
              color="neutral"
              variant="outline"
              :label="t.checks.select"
              :aria-label="t.checks.selectNamed[key]"
              :to="{ name: 'settings', params: { section: 'other-apps' } }"
            />
          </StatusRow>
          <StatusRow
            v-if="!open.has('leftovers')"
            :mark="checks.leftovers ? 'ok' : 'off'"
            :label="t.checks.leftoversName"
            :detail="checks.leftovers ? t.checks.noLeftovers : t.unknown"
          />
        </ul>
      </section>

      <section class="flex items-center gap-4 border-t border-default pt-4">
        <p class="flex-1 text-muted">
          {{ t.removeAllHint }}
        </p>
        <UButton
          color="error"
          variant="outline"
          :label="t.removeAll"
          :disabled="integration.busy || !changed"
          @click="removing = 'all'"
        />
      </section>
      <p class="flex gap-2">
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-list-checks"
          :label="t.setup"
          :to="{ name: 'setup' }"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-scroll-text"
          :label="text.logs.title"
          :to="{ name: 'logs' }"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-file-archive"
          :label="t.diagnostics.title"
          @click="exporting = true"
        />
      </p>
    </div>
  </div>
  <SystemDialogNote closed />
  <DiagnosticsDialog
    v-if="exporting"
    @close="exporting = false"
  />
  <RemoveAllDialog
    v-if="removing"
    :only-helper="removing === 'helper'"
    @close="removing = null"
  />
</template>
