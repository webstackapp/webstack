import { join } from 'node:path'
import { BrowserWindow, dialog, type WebContents } from 'electron'

/** Null if the user cancels. */
export async function chooseDiagnostics(sender: WebContents, folder: string): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(sender)
  const options: Electron.SaveDialogOptions = {
    title: 'Export diagnostics',
    defaultPath: join(folder, `webstack-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`),
    filters: [{ name: 'Zip archive', extensions: ['zip'] }],
  }
  const r = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
  return r.canceled || !r.filePath ? null : r.filePath
}
