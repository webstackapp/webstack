// Moves the data folder with everything in it (DATA-4). The copy runs at
// the next start, before the app opens a file (`moveData` in desktop/move.ts).
import { execFile } from 'node:child_process'
import { constants, copyFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '@shared/result'
import { isActive } from '@shared/runtimes'
import type { MovePlan } from '@shared/storage'
import type { RuntimeManager } from '../catalog/runtimes'
import type { CommandPath } from '../shims/command-path'
import type { Checks } from '../system/checks'
import type { DataFolder } from './data-folder'
import { exists, type DataFolderChoice, type PendingMove } from './data-folder-choice'
import { diskUse, freeSpace } from './disk'

/** The disk must have this space after the copy. */
const RESERVE = 500 * 1024 * 1024

export interface DataMoveOptions {
  choice: DataFolderChoice
  data: DataFolder
  runtimes: Pick<RuntimeManager, 'downloads'>
  checks: Pick<Checks, 'leftovers'>
  commandPath: Pick<CommandPath, 'status' | 'install' | 'remove'>
  /** Quits the app and starts it again. */
  restart: () => void
  log: (message: string) => void
}

export class DataMove {
  private next: PendingMove | null = null
  private last: Promise<void> | null = null

  constructor(private readonly o: DataMoveOptions) {}

  /** `WEBSTACK_DATA` has the path. */
  get fixed(): boolean {
    return this.o.choice.fixed
  }

  /** The folder of the last move, if it still has files of Webstack. */
  async old(): Promise<string | null> {
    return (await this.o.choice.rest().catch(() => null))?.folder ?? null
  }

  /** What a move to this folder does. */
  async check(folder: string): Promise<MovePlan> {
    const { choice, data } = this.o
    if (choice.fixed) throw new AppError('INVALID', 'The variable WEBSTACK_DATA has the path of the data folder. Change it there.')
    const old = await this.old()
    // Without its disk, the app can never delete it.
    if (old && (await exists(dirname(old)))) throw new AppError('IN_USE', 'Webstack did not delete the old folder of the last move yet. Start Webstack again.')
    const { path, existing } = await choice.check(folder, data.path)
    if (existing) throw new AppError('INVALID', `The folder ${path} already has data of Webstack. Select a different folder.`)
    const { sizes } = await diskUse(data)
    const size = Object.values(sizes).reduce((a, b) => a + b, 0) - sizes.downloads
    const parent = await existingFolder(path)
    const free = await freeSpace(parent).catch(() => null)
    const enough = free === null || free > size + RESERVE || (await sharesBlocks(data.path, parent))
    return { path, size, free, enough }
  }

  /** Makes the new folder, and starts the app again, which then copies the data. */
  async start(folder: string): Promise<void> {
    const { choice, data, runtimes, checks, commandPath, restart } = this.o
    if (this.next) return
    if (runtimes.downloads().some(isActive)) throw new AppError('IN_USE', 'A download runs. Wait for its end, or cancel it.')
    const { path, enough } = await this.check(folder)
    if (!enough) throw new AppError('INVALID', `The disk of ${path} does not have enough free space.`)
    // They can write to a database during the copy.
    const left = await checks.leftovers()
    if (left.length) throw new AppError('IN_USE', `Servers of an earlier run of Webstack did not stop: ${left.map((p) => p.program).join(', ')}. Stop them on the screen System.`)
    const commands = (await commandPath.status()).state !== 'off'
    await choice.prepareMove(path)
    const move = { from: data.path, to: path, commands }
    // Terminals would look for the commands in the old folder.
    if (commands) {
      await commandPath.remove().catch(async (e: Error) => {
        await choice.cancelMove({ ...move, commands: false })
        throw e
      })
    }
    this.next = move
    restart()
  }

  /** An editor with unsaved changes stopped the quit. */
  async cancel(): Promise<void> {
    const move = this.next
    if (!move) return
    this.next = null
    await this.o.choice.cancelMove(move)
    await this.finish('')
  }

  /** Call it when all programs have stopped. */
  async save(): Promise<void> {
    if (this.next) await this.o.choice.saveMove(this.next)
  }

  /** The last steps after the copy. The app must work with the new folder before this. */
  finish(companion: string): Promise<void> {
    // The companion can start again during the first call.
    this.last ??= this.finishNow(companion).finally(() => (this.last = null))
    return this.last
  }

  private async finishNow(companion: string): Promise<void> {
    const { choice, data, commandPath, log } = this.o
    let rest = await choice.rest()
    if (rest?.commands) {
      await commandPath.install()
      rest = { ...rest, commands: false }
      await choice.saveRest(rest.folder ? rest : null)
    }
    if (!rest?.folder || rest.folder === data.path) return
    const { folder } = rest
    if (await exists(join(folder, 'settings.json'))) {
      await promisify(execFile)(companion, ['delete-data', folder], { windowsHide: true })
      log(`deleted the old data folder ${folder}`)
    } else if (!(await exists(dirname(folder)))) return // Its disk is not connected.
    await choice.saveRest(null)
  }
}

async function existingFolder(path: string): Promise<string> {
  return (await exists(path)) || dirname(path) === path ? path : existingFolder(dirname(path))
}

/** On some disks, for example APFS and Btrfs, a copy needs no space until a file changes. */
async function sharesBlocks(data: string, target: string): Promise<boolean> {
  if ((await stat(data)).dev !== (await stat(target)).dev) return false
  const copy = join(data, '.clone-test')
  try {
    await copyFile(join(data, 'settings.json'), copy, constants.COPYFILE_FICLONE_FORCE)
    return true
  } catch {
    return false
  } finally {
    await rm(copy, { force: true })
  }
}
