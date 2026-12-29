import { onUnmounted, provide, reactive, ref, type InjectionKey, type Ref } from 'vue'
import { call, errorOf } from './api'
import { useProjectsStore } from './stores/projects'
import { text } from './text'

interface FieldStates {
  errors: Record<string, string | null>
  /** The field that was saved a moment ago. */
  saved: Ref<string | null>
}
/** How the rows of a form get the state of their fields. */
export const fieldStates: InjectionKey<FieldStates> = Symbol('field states')
const SAVED_MS = 2000

/**
 * Forms save each field when it changes. `save` keeps the error of each field,
 * so the message shows at the field that caused it.
 */
export function useFieldErrors(): FieldStates & { save: (field: string, work: Promise<string | null>) => Promise<boolean> } {
  const errors = reactive<Record<string, string | null>>({})
  const saved = ref<string | null>(null)
  let timer: number | undefined
  onUnmounted(() => clearTimeout(timer))
  async function save(field: string, work: Promise<string | null>): Promise<boolean> {
    errors[field] = await work
    clearTimeout(timer)
    saved.value = errors[field] === null ? field : null
    timer = window.setTimeout(() => (saved.value = null), SAVED_MS)
    return errors[field] === null
  }
  provide(fieldStates, { errors, saved })
  return { errors, saved, save }
}

/** Copies a text. `copied` is the key of the last copy for a moment, so its button shows a sign. */
export function useCopy(): { copied: Ref<string | null>; copy: (key: string, value: string) => Promise<void> } {
  const copied = ref<string | null>(null)
  let timer: number | undefined
  onUnmounted(() => clearTimeout(timer))
  return {
    copied,
    copy: async (key, value) => {
      await navigator.clipboard.writeText(value)
      copied.value = key
      clearTimeout(timer)
      timer = window.setTimeout(() => (copied.value = null), SAVED_MS)
    },
  }
}

/** The time now, for texts such as "Running for 5 s". */
export function useNow(): Ref<number> {
  const now = ref(Date.now())
  const timer = window.setInterval(() => (now.value = Date.now()), 1000)
  onUnmounted(() => clearInterval(timer))
  return now
}

/** Actions on a project that several screens have. `error` is the last failure. */
export function useProjectActions(): {
  error: Ref<string | null>
  open: (id: string, hostname?: string) => Promise<void>
  reveal: (id: string) => Promise<void>
  /** Opens the folder in the editor, the Git client or the terminal of the user. */
  openIn: (app: 'edit' | 'git-client' | 'terminal', id: string) => Promise<void>
  locate: (id: string) => Promise<void>
} {
  const projects = useProjectsStore()
  const error = ref<string | null>(null)
  return {
    error,
    open: async (id, hostname) => {
      error.value = await errorOf(hostname ? call('projects:open', id, hostname) : call('projects:open', id))
    },
    reveal: async (id) => {
      error.value = await errorOf(call('projects:reveal', id))
    },
    openIn: async (app, id) => {
      error.value = await errorOf(call(`projects:${app}`, id))
    },
    locate: async (id) => {
      const folder = await call('dialog:folder', text.folders.project)
      if (folder) error.value = await projects.relocate(id, folder)
    },
  }
}
