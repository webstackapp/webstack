// Changes the data folder at the first start, while it has nothing of the user
// (DATA-4). `DataMove` moves it later.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AppError } from '@shared/result'
import { isActive } from '@shared/runtimes'
import type { RuntimeManager } from '../catalog/runtimes'
import type { CommandPath } from '../shims/command-path'
import type { DataFolder } from './data-folder'
import { isUnused, type Candidate, type DataFolderChoice } from './data-folder-choice'
import type { SettingsStore } from './settings'

export interface FirstFolderOptions {
  choice: DataFolderChoice
  data: DataFolder
  settings: SettingsStore
  runtimes: Pick<RuntimeManager, 'downloads'>
  commandPath: Pick<CommandPath, 'remove'>
  /** Quits the app and starts it again. */
  restart: () => void
}

export class FirstFolder {
  private changed = false

  constructor(private readonly o: FirstFolderOptions) {}

  /** The user can select a different folder now. */
  async open(): Promise<boolean> {
    const { choice, data, settings, runtimes } = this.o
    if (choice.fixed || settings.get().general.setup_done || runtimes.downloads().some(isActive)) return false
    return isUnused(data)
  }

  check(folder: string): Promise<Candidate> {
    return this.o.choice.check(folder, this.o.data.path)
  }

  /** Uses the folder, and starts the app again. */
  async use(folder: string): Promise<void> {
    const { choice, settings, commandPath, restart } = this.o
    if (!(await this.open())) throw new AppError('IN_USE', 'Webstack uses its data folder already, so the folder cannot change now.')
    const { path } = await this.check(folder)
    // Terminals would look for the commands in the old folder.
    await commandPath.remove()
    // The file is necessary for `clean`.
    await choice.use(path, await settings.update({}))
    this.changed = true
    restart()
  }

  /** Deletes what the app made in the old folder, which nobody uses now. Call it when all programs have stopped. */
  async clean(companion: string): Promise<void> {
    // The limit: the app must always end.
    if (this.changed) await promisify(execFile)(companion, ['delete-data', this.o.data.path], { windowsHide: true, timeout: 10_000 })
  }
}
