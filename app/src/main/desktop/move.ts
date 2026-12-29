// The move of the data folder at the start of the app, before it opens a file.
// A small window shows the progress.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { app, ipcMain, powerSaveBlocker, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { IpcInvokeMap, MoveChannel } from '@shared/ipc'
import type { MoveView } from '@shared/storage'
import type { DataFolderChoice, PendingMove } from '../storage/data-folder-choice'
import { isAppPage, openWindow } from '../window'

/** `moved` and `kept`: the app can start. `quit`: the next start does the move. */
export type MoveEnd = 'moved' | 'kept' | 'quit'

type Wanted = 'copy' | 'cancel' | 'quit'

/** Copies the data, and waits for the user after an error. */
export class FolderMove extends EventEmitter<{ change: [MoveView] }> {
  view: MoveView
  private copy: ChildProcess | null = null
  private wanted: Wanted = 'copy'
  private answer: () => void = () => undefined

  constructor(
    private readonly choice: DataFolderChoice,
    private readonly move: PendingMove,
    private readonly companion: string,
  ) {
    super()
    this.view = { from: move.from, to: move.to, state: 'copy', percent: 0, error: null }
  }

  async run(): Promise<MoveEnd> {
    const wanted = (): Wanted => this.wanted
    for (;;) {
      if (wanted() === 'quit') return 'quit'
      let error: string | null
      try {
        if (wanted() === 'cancel') {
          // It fails if the disk is not connected.
          await promisify(execFile)(this.companion, ['move-data', '--clear', this.move.to], { windowsHide: true }).catch(() => undefined)
          await this.choice.cancelMove(this.move)
          return 'kept'
        }
        error = await this.copyAll()
        if (wanted() !== 'copy') continue
        if (error === null) {
          await this.choice.completeMove(this.move)
          return 'moved'
        }
      } catch (e) {
        error = (e as Error).message
      }
      if (wanted() === 'quit') continue
      this.wanted = 'copy'
      const answer = new Promise<void>((resolve) => (this.answer = resolve))
      this.show({ state: 'failed', error })
      await answer
    }
  }

  retry(): void {
    if (this.view.state === 'failed') this.answer()
  }

  /** Uses the old folder again. */
  cancel(): void {
    this.stop('cancel')
  }

  /** Leaves the move for the next start. */
  quit(): void {
    this.stop('quit')
  }

  private stop(wanted: 'cancel' | 'quit'): void {
    if (this.wanted === 'quit') return
    this.wanted = wanted
    this.show({ state: 'stops' })
    this.copy?.stdin?.end()
    this.answer()
  }

  private show(change: Partial<MoveView>): void {
    this.view = { ...this.view, ...change }
    this.emit('change', this.view)
  }

  /** Null: the copy is complete. */
  private async copyAll(): Promise<string | null> {
    this.show({ state: 'copy', percent: 0, error: null })
    const { from, to } = this.move
    const child = spawn(this.companion, ['move-data', from, to], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.copy = child
    let error = ''
    child.stdin.on('error', () => undefined)
    child.stderr.on('data', (text: Buffer) => console.log(`[move] ${text.toString().trimEnd()}`))
    createInterface(child.stdout).on('line', (line) => {
      const message = JSON.parse(line) as { percent?: number; error?: string }
      if (message.error) error = message.error
      else if (this.view.state === 'copy') this.show({ percent: message.percent ?? 0 })
    })
    const code = await new Promise<number | null>((resolve, reject) => child.once('error', reject).once('close', resolve))
    this.copy = null
    return code === 0 ? null : error || `The program that copies the data stopped (${code}).`
  }
}

/** Shows the window of the move until the move ends. */
export async function moveData(move: FolderMove, opened: (window: BrowserWindow | null) => void): Promise<MoveEnd> {
  // The main window opens later, and Electron would quit without a window.
  app.on('window-all-closed', () => undefined)
  const window = openWindow('move', { width: 480, height: 290, useContentSize: true, resizable: false, maximizable: false, fullscreenable: false })
  opened(window)
  const handle = <C extends MoveChannel>(channel: C, answer: () => IpcInvokeMap[C]['result']): void =>
    ipcMain.handle(channel, ({ sender, senderFrame }: IpcMainInvokeEvent) => {
      if (sender !== window.webContents || !senderFrame || !isAppPage(senderFrame)) throw new Error('untrusted sender')
      return answer()
    })
  handle('move:get', () => move.view)
  handle('move:cancel', () => (move.cancel(), null))
  handle('move:retry', () => (move.retry(), null))
  move.on('change', (view) => {
    if (window.isDestroyed()) return
    window.webContents.send('move:change', view)
    window.setProgressBar(view.state === 'copy' ? view.percent / 100 : -1)
  })
  // The app must not end before the program that copies.
  let ends = false
  const quit = (event: { preventDefault: () => void }): void => {
    if (ends) return
    event.preventDefault()
    // Electron ignores a new quit until this event is complete.
    setImmediate(() => move.quit())
  }
  app.on('will-quit', quit)
  window.on('closed', () => {
    opened(null)
    if (!ends) app.quit()
  })
  const awake = powerSaveBlocker.start('prevent-app-suspension')
  const end = await move.run()
  ends = true
  powerSaveBlocker.stop(awake)
  app.off('will-quit', quit)
  if (!window.isDestroyed()) window.destroy()
  return end
}
