import { defineStore } from 'pinia'
import { ref } from 'vue'

export type ProjectSource = 'new' | 'existing' | 'git'

/** Opens the "New project" dialog from any screen. */
export const useNewProjectStore = defineStore('new-project', () => {
  const source = ref<ProjectSource | null>(null)
  const open = (from: ProjectSource): void => void (source.value = from)
  const close = (): void => void (source.value = null)
  return { source, open, close }
})
