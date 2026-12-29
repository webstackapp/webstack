// On macOS, the Dock icon shows only while a window is open.
import { app, BrowserWindow } from 'electron'

/** Electron ignores a "hide" in the first second after a "show". This also prevents a short flash between two windows. */
const WAIT_MS = 1500

/** Call it before the first window. The package starts without the icon (`LSUIElement`). */
export function followWindows(): void {
  const { dock } = app
  if (!dock) return
  const update = (): void => {
    if (!BrowserWindow.getAllWindows().length) dock.hide()
  }
  app.on('browser-window-created', (_event, window) => {
    void dock.show()
    window.once('closed', () => setTimeout(update, WAIT_MS))
  })
}
