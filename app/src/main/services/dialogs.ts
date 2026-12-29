// The dialogs for the files of databases (SVC-30), and the start of a
// different database program (SVC-31).
import { join } from 'node:path'
import { BrowserWindow, dialog, shell, type WebContents } from 'electron'
import { AppError } from '@shared/result'
import { connection, databaseUrl, type Account } from '@shared/service'
import type { SettingsStore } from '../storage/settings'
import { startProgram } from '../apps/start'
import { clientCommand } from './client'
import { adminLogin } from './engines'
import type { Services } from './services'

/** Null if the user cancels. */
export async function chooseImport(sender: WebContents, database: string): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(sender)
  const title = `Import into the database "${database}"`
  const options: Electron.OpenDialogOptions = {
    title, message: title, properties: ['openFile'],
    filters: [{ name: 'SQL files', extensions: ['sql', 'gz', 'dump', 'backup'] }, { name: 'All files', extensions: ['*'] }],
  }
  const r = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
  return r.canceled ? null : (r.filePaths[0] ?? null)
}

export async function chooseExport(sender: WebContents, database: string, folder: string): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(sender)
  const options: Electron.SaveDialogOptions = {
    title: `Export the database "${database}"`,
    defaultPath: join(folder, `${database}-${new Date().toISOString().slice(0, 10)}.sql.gz`),
    // The name of the file decides the format. When the user selects a filter, the dialog of Linux does not
    // change the name, and the dialog of macOS changes only ".gz".
    filters: process.platform === 'win32'
      ? [{ name: 'Compressed SQL file', extensions: ['sql.gz', 'gz'] }, { name: 'SQL file', extensions: ['sql'] }]
      : [{ name: 'SQL files (.sql.gz, .sql)', extensions: ['gz', 'sql'] }],
  }
  const r = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
  return r.canceled || !r.filePath ? null : r.filePath
}

/** The instance must run, because the other program connects to it. */
export async function openClient(services: Services, settings: SettingsStore, id: string, database: string): Promise<null> {
  const { instance, account } = services.login(id, database)
  const own: Account | null = account && { ...account, databases: [database] }
  const admin = adminLogin(instance, database)
  const c = connection(instance, own ?? { databases: [database], user: admin.user, password: admin.password })
  const template = settings.get().general.database_client
  if (!template) {
    await shell.openExternal(databaseUrl(c)).catch(() => {
      throw new AppError('NOT_FOUND', 'No program on this computer opens database addresses. Install one, or set its command in the settings.')
    })
    return null
  }
  await startProgram(clientCommand(template, c), 'The database program')
  return null
}
