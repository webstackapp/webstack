// The editor windows: one for each open config file.
import { dirname } from 'node:path'
import type { BrowserWindow, WebContents } from 'electron'
import { isServiceFile, type ConfigFileId } from '@shared/config-file'
import type { IpcEvent, IpcEventMap } from '@shared/ipc'
import type { ServicesView } from '@shared/service'
import { watchFolders } from '../runtime/user-files'
import { focusWindow, openWindow } from '../window'
import type { ConfigFiles } from './files'

/** Shorter than the wait of the runner, so the text is new before the result of the check comes. */
const WAIT_MS = 100

interface Editor {
  /** ID of the project or the service. */
  owner: string
  service: boolean
  window: BrowserWindow
}

export class EditorWindows {
  private readonly windows = new Map<string, Editor>()

  constructor(private readonly files: ConfigFiles) {}

  async open(owner: string, file: ConfigFileId): Promise<void> {
    // Fails here for a file that does not exist, and not in a new window.
    const path = await this.files.path(owner, file)
    const key = `${owner}:${file}`
    const old = this.windows.get(key)
    if (old) return focusWindow(old.window)

    const window = openWindow('editor', { width: 860, height: 640, minWidth: 520, minHeight: 320 }, { query: { owner, file } })
    this.windows.set(key, { owner, service: isServiceFile(file), window })
    const unwatch = watchFolders([dirname(path)], () => window.webContents.send('config:change', null), WAIT_MS)
    window.on('closed', () => {
      unwatch()
      this.windows.delete(key)
    })
    // The page has unsaved changes and asks what to do with them (EDT-9).
    window.webContents.on('will-prevent-unload', () => focusWindow(window))
  }

  has(sender: WebContents): boolean {
    return [...this.windows.values()].some((e) => e.window.webContents === sender)
  }

  send<E extends IpcEvent>(event: E, value: IpcEventMap[E]): void {
    for (const { window } of this.windows.values()) window.webContents.send(event, value)
  }

  /** Closes the windows of a project that the user removes, also with unsaved changes. */
  closeProject(project: string): void {
    for (const e of [...this.windows.values()]) if (!e.service && e.owner === project) e.window.destroy()
  }

  /** Tells the windows about the services, and closes those of a service that the user deleted. */
  showServices(view: ServicesView): void {
    for (const e of [...this.windows.values()]) if (e.service && !view.instances.some((i) => i.id === e.owner)) e.window.destroy()
    this.send('services:change', view)
  }
}
