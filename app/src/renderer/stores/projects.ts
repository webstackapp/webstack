import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import type { VersionChange } from '@shared/detect'
import type { DuplicateInput, NewProject, Project, ProjectPatch, ProjectProblem, ProjectView } from '@shared/project'
import type { Result } from '@shared/result'
import type { Drop } from '@shared/service'
import { call, errorOf } from '../api'

export const useProjectsStore = defineStore('projects', () => {
  const list = shallowRef<ProjectView[]>([])
  const problems = shallowRef<readonly ProjectProblem[]>([])
  const loaded = ref(false)
  /** The version files with a new value (CLI-19). */
  const versionChanges = shallowRef<VersionChange[]>([])
  /** The projects whose Vite has an address that Safari does not load. */
  const viteHttp = shallowRef<string[]>([])
  /** Shared by the sidebar and the home screen. */
  const filter = ref('')

  const filtered = computed(() => {
    const words = filter.value.trim().toLowerCase()
    if (words === '') return list.value
    return list.value.filter(({ project: p }) => p.name.toLowerCase().includes(words) || p.hostnames.some((h) => h.includes(words)))
  })

  const byId = (id: string): ProjectView | undefined => list.value.find((v) => v.project.id === id)

  async function load(): Promise<void> {
    const r = await call('projects:list')
    list.value = r.projects
    problems.value = r.problems
    loaded.value = true
  }

  async function loadVersions(): Promise<void> {
    window.webstack.on('versions:change', (list) => (versionChanges.value = list))
    versionChanges.value = await call('versions:list')
    window.webstack.on('vite-http:change', (list) => (viteHttp.value = list))
    viteHttp.value = await call('vite-http:list')
  }

  /** Reads the list again after a change. Returns the error text, or null. */
  async function change(work: Parameters<typeof errorOf>[0]): Promise<string | null> {
    const error = await errorOf(work)
    await load()
    return error
  }

  const update = (id: string, patch: ProjectPatch): Promise<string | null> => change(call('projects:update', id, patch))
  const relocate = (id: string, root: string): Promise<string | null> => change(call('projects:relocate', id, root))
  const setManual = (id: string, manual: boolean): Promise<string | null> => change(call('projects:set-manual', id, manual))
  const remove = (id: string, drop: Record<string, Drop>): Promise<string | null> => change(call('projects:remove', id, drop))

  /** Returns the error text, or null, also if the user cancels. */
  const addExtension = (id: string): Promise<string | null> => change(call('extensions:add', id))
  const switchExtension = (id: string, extension: string, on: boolean): Promise<string | null> => change(call('extensions:switch', id, extension, on))
  const removeExtension = (id: string, extension: string): Promise<string | null> => change(call('extensions:remove', id, extension))

  const create = (project: NewProject): Promise<{ id: string } | { error: string }> => add(call('projects:create', project))
  const duplicate = (id: string, input: DuplicateInput): Promise<{ id: string } | { error: string }> => add(call('projects:duplicate', id, input))
  async function add(work: Promise<Result<Project>>): Promise<{ id: string } | { error: string }> {
    const error = await change(work)
    if (error !== null) return { error }
    const r = await work
    return r.ok ? { id: r.value.id } : { error: r.error.message }
  }

  return { list, problems, loaded, versionChanges, viteHttp, loadVersions, filter, filtered, byId, load, update, relocate, setManual, remove, addExtension, switchExtension, removeExtension, create, duplicate }
})
