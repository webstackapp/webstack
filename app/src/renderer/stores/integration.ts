// What the app changes on the system: the helper, the hosts file, the trust in
// the local CA, the start at login, and the certificates of the projects (APP-34).
import { defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef } from 'vue'
import type { SystemChecks } from '@shared/diagnostics'
import type { Result } from '@shared/result'
import type { PathStatus } from '@shared/rpc/PathStatus'
import type { TrustStore } from '@shared/rpc/TrustStore'
import type { CertificateStatus, SystemStatus, TrustView } from '@shared/status'
import { isUntrusted, systemProblems } from '@shared/system'
import { call, errorOf } from '../api'
import { text } from '../text'
import { useRunsStore } from './runs'
import { useRuntimesStore } from './runtimes'
import { useSettingsStore } from './settings'

/** The rows of the System screen that have actions. */
type Row = 'helper' | 'hosts' | 'ca' | 'path' | 'leftovers' | TrustStore

/** The helper changes these stores without a dialog. */
export const OF_HELPER: readonly TrustStore[] = ['system', 'firefox-policy']

export const useIntegrationStore = defineStore('integration', () => {
  const runs = useRunsStore()
  const runtimes = useRuntimesStore()
  const settings = useSettingsStore()
  const system = shallowRef<SystemStatus | null>(null)
  const trust = shallowRef<TrustView | null>(null)
  /** The commands of Webstack in new terminals. */
  const path = shallowRef<PathStatus | null>(null)
  const checks = shallowRef<SystemChecks | null>(null)
  const certificates = shallowRef<ReadonlyMap<string, CertificateStatus>>(new Map())
  /** The app starts when the user signs in. Null: this build cannot do it. */
  const atLogin = ref<boolean | null>(null)
  /** An action runs. It can wait for a dialog of the system. */
  const busy = ref(false)
  const errors = reactive<Partial<Record<Row, string | null>>>({})
  /** The user closed the dialog of the last action of the row. */
  const closed = reactive<Partial<Record<Row, boolean>>>({})
  /** The same, for the last action of all rows. `partly`: "Remove all" changed something before. */
  const lastClosed = ref<'nothing' | 'partly' | null>(null)
  /** "Remove all" runs, and removed something. */
  let removed = false

  const problems = computed(() =>
    systemProblems({ system: system.value, trust: trust.value, path: path.value, sysdeps: runtimes.view.sysdeps, leftovers: checks.value?.leftovers ?? [], router: runs.router, network: settings.settings!.network }),
  )
  const untrusted = computed(() => isUntrusted(trust.value))

  const setCertificates = (list: CertificateStatus[]): void => void (certificates.value = new Map(list.map((c) => [c.id, c])))

  async function readTrust(): Promise<void> {
    const r = await call('trust:status')
    if (r.ok) trust.value = r.value
    errors.ca = r.ok ? null : r.error.message
  }

  async function readPath(): Promise<void> {
    const r = await call('path:status')
    if (r.ok) path.value = r.value
    errors.path = r.ok ? null : r.error.message
  }

  const readLogin = async (): Promise<void> => void (atLogin.value = await call('login-item:get'))

  /** Returns the error text, or null. */
  async function setAtLogin(on: boolean): Promise<string | null> {
    const error = await errorOf(call('login-item:set', on))
    await readLogin()
    return error
  }
  const readChecks = async (): Promise<void> => void (checks.value = await call('system:checks'))

  /** Reads all states again. The companion must answer, so the first screen does not wait for this. */
  async function refresh(): Promise<void> {
    const readSystem = async (): Promise<void> => void (system.value = await call('system:status'))
    await Promise.all([readSystem(), readTrust(), readPath(), readLogin(), readChecks()])
  }

  async function load(): Promise<void> {
    window.webstack.on('system:status', (s) => (system.value = s))
    window.webstack.on('certs:status', setCertificates)
    setCertificates(await call('certs:status'))
    await refresh()
  }

  /** Runs one action and keeps its error at the row. The user closed the dialog: that is not an error. */
  async function act(row: Row, work: () => Promise<Result<unknown>>): Promise<boolean> {
    busy.value = true
    errors[row] = null
    closed[row] = false
    lastClosed.value = null
    try {
      const r = await work()
      if (!r.ok && r.error.code === 'CANCELLED') {
        closed[row] = true
        lastClosed.value = removed ? 'partly' : 'nothing'
      } else if (!r.ok) errors[row] = r.error.message
      return r.ok
    } catch (e) {
      errors[row] = text.common.unexpected((e as Error).message)
      return false
    } finally {
      busy.value = false
    }
  }

  async function install(): Promise<void> {
    const { other_user: moved } = system.value?.helper ?? {}
    if (!(await act('helper', () => call('system:install')))) return
    // An error from the time without the helper.
    for (const store of OF_HELPER) errors[store] = null
    await refresh()
    // The stores of the helper had the CA of the other user.
    if (!moved || untrusted.value) return
    for (const { store, state } of trust.value?.stores ?? []) if (OF_HELPER.includes(store) && state === 'not-trusted') await setTrust(store, true)
  }
  async function uninstall(): Promise<void> {
    if (await act('helper', () => call('system:uninstall'))) await refresh()
  }
  async function repair(): Promise<void> {
    system.value = await call('system:repair')
  }
  async function setTrust(store: TrustStore, on: boolean): Promise<boolean> {
    const ok = await act(store, () => call(on ? 'trust:install' : 'trust:remove', store))
    await readTrust()
    // One change can also correct a store that failed before.
    if (ok && on) for (const s of trust.value?.stores ?? []) if (s.state === 'trusted') errors[s.store] = null
    return ok
  }
  async function setPath(on: boolean): Promise<void> {
    if (await act('path', () => call(on ? 'path:install' : 'path:remove'))) await readPath()
  }
  async function stopLeftovers(): Promise<void> {
    await act('leftovers', () => call('system:stop-leftovers'))
    await readChecks()
  }
  /** The helper is not there for this user, so the app cannot change this store. */
  function needsHelper(store: TrustStore): boolean {
    const helper = system.value?.helper
    return OF_HELPER.includes(store) && helper !== undefined && helper !== null && (!helper.installed || helper.other_user)
  }

  /** The setup does only what is possible without the helper, because the user can close its dialog. */
  const trustPossible = (): Promise<void> => trustEach((store) => !needsHelper(store))
  const trustAll = (): Promise<void> => trustEach(() => true)

  /** One change can do more than one store, so each step reads the state again. */
  async function trustEach(which: (store: TrustStore) => boolean): Promise<void> {
    for (const { store } of trust.value?.stores ?? []) {
      if (!which(store)) continue
      const state = trust.value?.stores.find((s) => s.store === store)?.state
      if (state === 'not-trusted' || state === 'needs-certutil') await setTrust(store, true)
    }
  }
  /** Undoes all changes to the system (APP-34). The helper is last, because it removes the CA from the system store. */
  async function removeAll(): Promise<void> {
    await removeEach().finally(() => (removed = false))
  }
  async function removeEach(): Promise<void> {
    if (path.value && path.value.state !== 'off') {
      await setPath(false)
      removed = !errors.path
    }
    // The user can turn it off in the system, and then the entry is still there.
    if (atLogin.value !== null) {
      const was = atLogin.value
      await setAtLogin(false)
      if (was && !atLogin.value) removed = true
    }
    for (const { store } of trust.value?.stores ?? []) {
      const { state, earlier } = trust.value?.stores.find((s) => s.store === store) ?? {}
      if (state === 'trusted' || earlier) {
        if (!(await setTrust(store, false))) return
        removed = true
      }
      // Some of the profiles can trust the CA. A damaged profile must not stop the other steps.
      const partly = store === 'firefox-profiles' || store === 'nss-chrome'
      if (partly && state === 'not-trusted' && trust.value?.ca) await setTrust(store, false)
    }
    if (system.value?.helper?.installed) await uninstall()
  }
  const exportCa = (): Promise<boolean> => act('ca', () => call('trust:export'))
  /** An error is in the status of the certificate. */
  const reissue = (id: string): Promise<unknown> => call('certs:reissue', id)

  return {
    system, trust, path, checks, certificates, atLogin, busy, errors, closed, lastClosed, problems, untrusted,
    load, readLogin, setAtLogin, refresh, install, uninstall, repair, setPath, stopLeftovers, setTrust, needsHelper, trustPossible, trustAll, removeAll, exportCa, reissue,
  }
})
