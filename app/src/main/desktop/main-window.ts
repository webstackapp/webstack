// The main window. The app and the projects continue without it (APP-11).
import { app, dialog, type BrowserWindow, type WebContents } from 'electron'
import type { IpcEvent, IpcEventMap } from '@shared/ipc'
import type { SettingsStore } from '../storage/settings'
import { focusWindow, openWindow, type OpenOptions } from '../window'
import { notify } from './notify'
import { text } from './text'
import type { AppTray } from './tray'
import type { WindowPlace } from './window-place'

export interface MainWindowOptions {
  settings: SettingsStore
  tray: Pick<AppTray, 'ready'>
  place: WindowPlace
  /** The app quits now, so a window that closes must close. */
  quits: () => boolean
}

export class MainWindow {
  private window: BrowserWindow | null = null

  constructor(private readonly o: MainWindowOptions) {}

  /** The window, if the user can see it or can bring it back from the task bar. */
  get open(): BrowserWindow | null {
    return this.window
  }

  has(sender: WebContents): boolean {
    return sender === this.window?.webContents
  }

  send<E extends IpcEvent>(event: E, value: IpcEventMap[E]): void {
    this.window?.webContents.send(event, value)
  }

  /** The user can see it. It can be behind another window. */
  get visible(): boolean {
    return !!this.window && this.window.isVisible() && !this.window.isMinimized()
  }

  /** Opens the window, or brings it to the front. */
  show(): void {
    if (this.window) return focusWindow(this.window)
    this.create()
  }

  /** The same, with one screen. */
  showScreen(route: string): void {
    if (!this.window) return this.create({ route })
    this.send('app:open', route)
    focusWindow(this.window)
  }

  /** Without a tray, a start at login shows the app only in the task bar. */
  showMinimized(): void {
    if (!this.window) this.create({ minimized: true })
  }

  private create(options: Pick<OpenOptions, 'route' | 'minimized'> = {}): void {
    const { place } = this.o
    const window = openWindow('index', { width: 1100, height: 720, minWidth: 800, minHeight: 500, ...place.options() }, { ...options, maximized: place.maximized })
    this.window = window
    place.follow(window)
    // An app without a Dock icon does not come to the front by itself.
    if (process.platform === 'darwin') window.once('show', () => app.focus({ steal: true }))
    window.on('close', (event) => {
      if (this.o.quits()) return
      if (!this.o.settings.get().general.close_to_tray) {
        event.preventDefault()
        // It can ask first, and the window must not be gone if the user cancels.
        app.quit()
      } else if (process.platform === 'linux') {
        event.preventDefault()
        void this.leave(window)
      } else this.explain()
    })
    window.on('closed', () => (this.window = null))
  }

  /**
   * The icon can be difficult to find, so the first time, a notification tells
   * where it is. macOS then also asks for the permission, and can lose this one.
   */
  private explain(): void {
    const { settings } = this.o
    if (settings.get().general.close_note) return
    void settings.update({ general: { close_note: true } }).catch(() => undefined)
    notify(text.notices.closed, () => this.show())
  }

  /** Closes the window only if the desktop has a tray. Otherwise the user could not open it again. */
  private async leave(window: BrowserWindow): Promise<void> {
    const { settings } = this.o
    if (await this.o.tray.ready()) {
      if (window.isDestroyed()) return
      window.destroy()
      this.explain()
      return
    }
    if (!settings.get().general.no_tray_note) {
      await settings.update({ general: { no_tray_note: true } }).catch(() => undefined)
      const { title, detail, ok } = text.noTray
      await dialog.showMessageBox(window, { type: 'info', message: title, detail, buttons: [ok] })
    }
    if (!window.isDestroyed()) window.minimize()
  }
}
