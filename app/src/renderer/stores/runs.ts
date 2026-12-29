// What runs now: the state of each project (PRJ-30) and of the front router.
import { defineStore } from 'pinia'
import { computed, shallowRef } from 'vue'
import { configFileAt } from '@shared/config-file'
import type { ProjectStatus, RouterStatus } from '@shared/status'
import type { ProjectView } from '@shared/project'
import type { UiState } from '../components/state'
import { call } from '../api'
import { text } from '../text'
import { useProjectsStore } from './projects'
import { useSettingsStore } from './settings'

export const useRunsStore = defineStore('runs', () => {
  const statuses = shallowRef<ReadonlyMap<string, ProjectStatus>>(new Map())
  const router = shallowRef<RouterStatus>({ state: 'stopped', http: null, https: null, detail: null })
  const settings = useSettingsStore()
  const projects = useProjectsStore()

  const status = (id: string): ProjectStatus => statuses.value.get(id) ?? { id, state: 'stopped', parts: [], commands: [], problem: null, config_error: null, applying: false }
  const isUp = (id: string): boolean => ['running', 'degraded'].includes(status(id).state)
  const isBusy = (id: string): boolean => ['starting', 'stopping'].includes(status(id).state)
  /** Why a project does not run as it must, or null. */
  function trouble(id: string): string | null {
    const s = status(id)
    // The project can run with its last valid config (WEB-35).
    if (s.config_error) return text.project.configError(s.config_error, configFileAt(id, s.config_error.file))
    if (s.problem) return s.problem
    const part = s.state === 'degraded' ? s.parts.find((p) => !p.ok) : undefined
    return part ? [part.name, part.detail].filter(Boolean).join(': ') : (s.warning ?? null)
  }

  /** The state that the screens show: a missing folder is more important than the state of the project. */
  const stateOf = ({ project, folder_missing }: ProjectView): UiState => (folder_missing ? 'missing' : status(project.id).state)

  /** Public ports for URLs. The router can use other ports than the settings (SYS-5). */
  const ports = computed(() => {
    const { http_port, https_port } = settings.settings!.network
    return { http_port: router.value.http ?? http_port, https_port: router.value.https ?? https_port }
  })

  async function load(): Promise<void> {
    // Listen first, so no change is lost.
    window.webstack.on('projects:status', (s) => (statuses.value = new Map(statuses.value).set(s.id, s)))
    window.webstack.on('router:status', (s) => (router.value = s))
    const [list, now] = await Promise.all([call('projects:statuses'), call('router:status')])
    statuses.value = new Map(list.map((s) => [s.id, s]))
    router.value = now
  }

  // A failure is in `problem` of the status, so callers do not read the result.
  const start = async (id: string): Promise<void> => {
    await call('projects:start', id)
    // The folder can be gone since the last look at it (PRJ-48).
    await projects.load()
  }
  const stop = (id: string): Promise<unknown> => call('projects:stop', id)
  const restart = async (id: string): Promise<void> => {
    await call('projects:restart', id)
    await projects.load()
  }
  const startAll = (): Promise<unknown> => call('projects:start-all')
  const stopAll = (): Promise<unknown> => call('projects:stop-all')
  const restartRouter = (): Promise<unknown> => call('router:restart')

  return { statuses, router, ports, status, isUp, isBusy, stateOf, trouble, load, start, stop, restart, startAll, stopAll, restartRouter }
})
