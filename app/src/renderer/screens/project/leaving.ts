// What happens to the databases of a project that leaves a service (PRJ-52, SVC-24).
import { computed, reactive, type ComputedRef } from 'vue'
import type { Project } from '@shared/project'
import { instanceTitle, isDatabase, type Drop } from '@shared/service'
import { useServicesStore } from '../../stores/services'
import { text } from '../../text'

const t = text.services.leave
export type Choice = keyof typeof t.choices

export interface LeavingRow {
  id: string
  label: string
  options: { value: Choice; label: string }[]
}
export interface Leaving {
  rows: ComputedRef<LeavingRow[]>
  choices: Record<string, Choice>
  /** Exports what the user selected. Returns what to delete, by instance, or an error text. */
  finish: () => Promise<Record<string, Drop> | string>
}

/** `instance`: only this service, otherwise all services of the project. */
export function useLeaving(project: () => Project, instance?: string): Leaving {
  const services = useServicesStore()
  const choices = reactive<Record<string, Choice>>({})

  /** One question for each database, and one for an instance that only this project uses. */
  const items = computed(() =>
    project().services.flatMap(({ instance: id, account }) => {
      const i = services.byId(id)
      if (!i || (instance !== undefined && id !== instance)) return []
      const databases = account?.databases ?? []
      if (i.project !== null) return [{ id, instance: id, own: true, databases, canExport: isDatabase(i.service) && databases.length > 0, label: t.instance(instanceTitle(i)) }]
      return databases.map((db) => ({ id: `${id}/${db}`, instance: id, own: false, databases: [db], canExport: true, label: t.database(db, instanceTitle(i)) }))
    }),
  )
  const rows = computed(() =>
    items.value.map(({ id, label, canExport }) => ({
      id, label, options: (['keep', ...(canExport ? (['export'] as const) : []), 'delete'] as const).map((value) => ({ value, label: t.choices[value] })),
    })),
  )
  async function finish(): Promise<Record<string, Drop> | string> {
    const leave = items.value.filter((x) => (choices[x.id] ?? 'keep') !== 'keep')
    // All files first: if one is missing, nothing is lost.
    for (const x of leave.filter((y) => choices[y.id] === 'export')) {
      for (const db of x.databases) if (!(await services.transfer('export', x.instance, db))) return services.results[x.instance]?.text ?? t.cancelled(db)
    }
    const drop: Record<string, Drop> = {}
    for (const x of leave) drop[x.instance] = x.own ? 'instance' : [...((drop[x.instance] as string[] | undefined) ?? []), ...x.databases]
    return drop
  }
  return { rows, choices, finish }
}
