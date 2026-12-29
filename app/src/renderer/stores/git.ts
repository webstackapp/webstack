import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import type { GitState, GitView } from '@shared/git'
import { call } from '../api'

/** The Git repositories of the projects. The core sends each change. */
export const useGitStore = defineStore('git', () => {
  const view = shallowRef<GitView>({ installed: true, states: [] })
  const stateOf = (project: string): GitState | undefined => view.value.states.find((s) => s.project === project)

  async function load(): Promise<void> {
    window.webstack.on('git:change', (v) => (view.value = v))
    view.value = await call('git:view')
  }

  return { view, stateOf, load }
})
