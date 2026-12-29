// Saves the CA certificate for another device (TLS-5).
import { copyFile } from 'node:fs/promises'
import { BrowserWindow, dialog, type WebContents } from 'electron'
import type { Certificates } from './certificates'

/** Returns false if the user cancels. */
export async function exportCa(certs: Certificates, sender: WebContents): Promise<boolean> {
  const { cert_path } = await certs.ca()
  const window = BrowserWindow.fromWebContents(sender)
  // Phones and Windows open `.crt` files.
  const options = { defaultPath: 'webstack-ca.crt', filters: [{ name: 'Certificate', extensions: ['crt', 'pem'] }] }
  const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
  if (canceled || !filePath) return false
  await copyFile(cert_path, filePath)
  return true
}
