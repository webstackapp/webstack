import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import type { Project } from '@shared/project'
import { hasLines, servicePackage, type Drop, instanceTitle, type InstanceView, type MoveTarget, type ServicesView } from '@shared/service'
import { call, errorOf } from '../api'
import type { UiState } from '../components/state'
import { text } from '../text'
import { useSystemStore } from './system'

export interface Result { ok: boolean; text: string; database?: string; project?: string }

/** The databases and other services. The core sends each change. */
export const useServicesStore = defineStore('services', () => {
  const system = useSystemStore()
  const view = shallowRef<ServicesView>({ instances: [], problems: [] })
  const byId = (id: string): InstanceView | undefined => view.value.instances.find((i) => i.id === id)
  /** For the icons of the screens. */
  const stateOf = ({ state }: InstanceView): UiState => (state === 'failed' ? 'degraded' : state)
  const running = computed(() => view.value.instances.filter((i) => i.state === 'running').length)

  /** The work that runs now, by `<instance>/<database>`. It continues if the user opens a different screen. */
  const jobs = ref<Record<string, 'import' | 'export' | 'move'>>({})
  /** Where the databases of a project go now, by `<project>/<instance>`. */
  const moves = ref<Record<string, string>>({})
  /**
   * The result of the last work on each instance: with a database, or of the
   * move of one project. The next work, or a different screen, removes it.
   */
  const results = ref<Record<string, Result | null>>({})

  async function load(): Promise<void> {
    window.webstack.on('services:change', (v) => (view.value = v))
    view.value = await call('services:list')
  }
  /** Counts the sizes again, and looks for new databases and changed config files. */
  const refresh = (): Promise<unknown> => call('services:list')

  /** The packages that a project needs for its services. */
  const packagesOf = ({ services }: Project): { package: string; line: string | null }[] =>
    services.flatMap(({ instance }) => {
      const i = byId(instance)
      return i ? [{ package: servicePackage(i.service, system.app!.platform), line: hasLines(i.service) ? i.line : null }] : []
    })

  /** Imports a file or exports the database. The core asks for the file. Returns false if there is no file. */
  async function transfer(job: 'import' | 'export', id: string, database: string): Promise<boolean> {
    const key = `${id}/${database}`
    if (jobs.value[key]) return false
    jobs.value[key] = job
    results.value[id] = null
    const work = call(job === 'import' ? 'services:import' : 'services:export', id, database)
    const error = await errorOf(work)
    delete jobs.value[key]
    if (error !== null) {
      results.value[id] = { ok: false, text: error, database }
      return false
    }
    const r = await work
    const file = r.ok ? r.value : null
    if (file === null) return false
    results.value[id] = { ok: true, text: job === 'import' ? text.services.imported(file, database) : text.services.exported(database, file), database }
    return true
  }

  const useText = (id: string): string => {
    const i = byId(id)
    return i ? text.services.move.done(instanceTitle(i), i.port) : ''
  }

  /** Copies the databases of a project to a different instance (SVC-33). The list of databases shows the result. */
  async function move(project: Project, id: string, target: MoveTarget): Promise<void> {
    const key = `${project.id}/${id}`
    const from = byId(id)
    if (!from || moves.value[key]) return
    const databases = project.services.find((s) => s.instance === id)?.account?.databases.map((db) => `${id}/${db}`) ?? []
    moves.value[key] = text.services.move.place(instanceTitle({ ...from, line: target.line }), target.dedicated)
    for (const db of databases) jobs.value[db] = 'move'
    results.value[id] = null
    const work = call('services:move', project.id, id, target)
    const error = await errorOf(work)
    delete moves.value[key]
    for (const db of databases) delete jobs.value[db]
    if (error !== null) return void (results.value[id] = { ok: false, text: error, project: project.id })
    const r = await work
    if (r.ok) results.value[r.value] = { ok: true, text: useText(r.value), project: project.id }
  }

  async function useCopy(project: string, id: string, other: string): Promise<string | null> {
    const error = await errorOf(call('services:use-copy', project, id, other))
    if (error === null) results.value[other] = { ok: true, text: useText(other), project }
    return error
  }

  const detach = (project: string, id: string, drop: Drop): Promise<string | null> => errorOf(call('services:detach', project, id, drop))

  return { view, byId, stateOf, running, jobs, moves, results, load, refresh, packagesOf, transfer, move, useCopy, detach }
})
