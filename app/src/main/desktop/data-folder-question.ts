// The question at the start if the app cannot use its data folder. No
// window and no settings exist at this time.
import { setTimeout as sleep } from 'node:timers/promises'
import { app, dialog } from 'electron'
import { AppError } from '@shared/result'
import type { DataFolder } from '../storage/data-folder'
import type { DataFolderChoice, Suggestion } from '../storage/data-folder-choice'
import { text } from './text'

/** After a login, the system needs some time to connect an external disk. */
const DISK_MS = 30_000

export type Answer = 'retry' | 'select' | 'suggestion' | 'quit'

export interface Question {
  /** The first answer is the usual one. */
  ask: (problem: string, answers: Answer[], suggestion: Suggestion | null) => Promise<Answer>
  /** Null: the user closed the dialog. */
  select: () => Promise<string | null>
}

/** Opens the data folder, or a different one that the user selects. Null: the user wants to quit. */
export async function openDataFolder(choice: DataFolderChoice, question: Question, wait: number): Promise<DataFolder | null> {
  const end = Date.now() + wait
  for (;;) {
    let problem: string
    let missing: boolean
    try {
      return await choice.open()
    } catch (e) {
      if (choice.fixed) throw e
      missing = e instanceof AppError && e.code === 'FOLDER_MISSING'
      if (missing && Date.now() < end) {
        await sleep(500)
        continue
      }
      problem = (e as Error).message
    }
    for (let done = false; !done; ) {
      const suggestion = await choice.suggestion()
      // The data of the user is possibly on a disk that they can connect.
      const answers: Answer[] = !suggestion ? ['retry', 'select', 'quit'] : missing ? ['retry', 'select', 'suggestion', 'quit'] : ['suggestion', 'select', 'retry', 'quit']
      const answer = await question.ask(problem, answers, suggestion)
      if (answer === 'quit') return null
      if (answer === 'retry') break
      const folder = answer === 'suggestion' ? suggestion?.path : await question.select()
      if (!folder) continue
      try {
        // The usual folder needs no check: it can have the data of the user.
        await choice.use(answer === 'suggestion' ? folder : (await choice.check(folder, null)).path)
        done = true
      } catch (e) {
        problem = (e as Error).message
      }
    }
  }
}

export const loginWait = (atLogin: boolean): number => (atLogin ? DISK_MS : 0)

/** The dialogs of the system. */
export const dataFolderDialogs: Question = {
  async ask(problem, answers, suggestion) {
    const t = text.dataFolder
    const other = suggestion && (suggestion.usual ? t.useUsual : t.use(suggestion.path))
    const labels: Record<Answer, string> = { retry: t.retry, select: t.select, suggestion: other ?? '', quit: t.quit }
    // An app without a window does not come to the front by itself.
    if (process.platform === 'darwin') app.focus({ steal: true })
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: t.title,
      detail: [problem, t.detail, ...(suggestion?.usual ? [t.usual(suggestion.path)] : [])].join('\n\n'),
      buttons: answers.map((a) => labels[a]),
      defaultId: 0,
      cancelId: answers.length - 1,
      noLink: true,
    })
    return answers[response] ?? 'quit'
  },
  async select() {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: text.dataFolder.dialog,
      message: text.dataFolder.dialog,
      properties: ['openDirectory', 'createDirectory'],
    })
    return canceled ? null : (filePaths[0] ?? null)
  },
}
