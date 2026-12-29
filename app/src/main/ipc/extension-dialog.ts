// The dialog for a compiled PHP extension (PHP-12).
import { BrowserWindow, dialog, type WebContents } from 'electron'

/** Null if the user cancels. */
export async function chooseExtension(sender: WebContents): Promise<string[] | null> {
  const windows = process.platform === 'win32'
  const window = BrowserWindow.fromWebContents(sender)
  // GNOME cuts a long title.
  const title = windows ? 'PHP extension and the DLL files that it needs' : 'PHP extension'
  const options: Electron.OpenDialogOptions = {
    title, message: title,
    properties: windows ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: 'PHP extensions', extensions: [windows ? 'dll' : 'so'] }],
  }
  const r = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
  return r.canceled || r.filePaths.length === 0 ? null : r.filePaths
}
