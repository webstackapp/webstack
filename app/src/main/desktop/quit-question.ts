// The question before the app quits, because all servers stop (APP-11).
import { app, dialog, type BrowserWindow } from 'electron'
import type { Project } from '@shared/project'
import { instanceName, type InstanceView } from '@shared/service'
import { isLive, type ProjectStatus } from '@shared/status'
import { text } from './text'

const MAX_NAMES = 8

/** What the user started and what stops with the app. A pinned service always runs, so it is not a reason to ask. */
export function whatRuns(projects: readonly Project[], status: (id: string) => ProjectStatus, instances: readonly InstanceView[]): string[] {
  const up = new Set(projects.filter((p) => status(p.id).state !== 'stopped').map((p) => p.id))
  return [
    ...projects.filter((p) => up.has(p.id)).map((p) => p.name),
    // A process or a task can run while its project is stopped.
    ...projects.filter((p) => !up.has(p.id)).flatMap((p) => {
      const live = new Set(status(p.id).commands.filter(isLive).map((c) => c.id))
      return p.commands.filter((c) => live.has(c.id)).map((c) => text.quit.task(p.name, c.name))
    }),
    ...instances.filter((i) => ['starting', 'running'].includes(i.state) && !i.pinned && !i.projects.some((id) => up.has(id))).map(instanceName),
  ]
}

/** True: the user wants to quit. `signal` closes the question. */
export async function askQuit(names: readonly string[], parent: BrowserWindow | null, signal: AbortSignal): Promise<boolean> {
  const t = text.quit
  const shown = names.length > MAX_NAMES ? [...names.slice(0, MAX_NAMES - 1), t.more(names.length - MAX_NAMES + 1)] : [...names]
  const options = { type: 'question' as const, message: t.title, detail: t.detail(shown), buttons: [t.quit, t.cancel], defaultId: 0, cancelId: 1, noLink: true, signal }
  if (process.platform === 'darwin') app.focus({ steal: true })
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
  return response === 0
}
