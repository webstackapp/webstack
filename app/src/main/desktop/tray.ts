// The icon in the tray, or in the menu bar of macOS (APP-10).
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { app, Menu, Tray } from 'electron'
import { hasTrayHost, watchTrayHost } from './tray-host'
import type { TrayState, TrayView } from './tray-menu'

/** Changes in this time make one new menu. */
const WAIT_MS = 100
/** After the login, or after the start of its tray, the desktop can need this time until it shows icons. */
const HOST_MS = 10_000
/**
 * macOS can block the app forever if it makes the icon at the same time as the
 * first window. The window is ready in this time.
 */
const MAC_MS = 2000

/** macOS colours a "Template" image itself. Electron finds the files for other scale factors. */
function icon(state: TrayState): string {
  const name = process.platform === 'darwin' ? `${state}Template` : process.platform === 'linux' ? `${state}-linux` : state
  return join(app.getAppPath(), 'resources/tray', `${name}.png`)
}

export class AppTray {
  private tray: Tray | null = null
  private timer: NodeJS.Timeout | undefined
  private shown = ''
  private closed = false
  private stopWatch: (() => void) | null = null
  private wait: Promise<boolean> | null = null

  /** `view` tells what the tray must show now. `show` opens the window. */
  constructor(
    private readonly view: () => TrayView,
    private readonly show: () => void,
  ) {}

  /** Makes the icon if the desktop can show it. False: there is no icon. It then comes when the desktop can show it. */
  async ready(): Promise<boolean> {
    const host = process.platform !== 'linux' || (await hasTrayHost())
    if (process.platform === 'darwin' && !this.tray) await sleep(MAC_MS)
    if (this.closed) return false
    if (!host) {
      this.remove()
      this.stopWatch ??= watchTrayHost(() => void this.readySoon())
      return false
    }
    this.endWatch()
    if (!this.tray) {
      this.tray = new Tray(icon(this.view().state))
      // macOS shows the menu at a click. On Linux, the desktop decides.
      if (process.platform !== 'darwin') this.tray.on('click', this.show)
      this.draw()
    }
    return true
  }

  /** The same, but it waits for the desktop. */
  readySoon(): Promise<boolean> {
    this.wait ??= this.waitForHost().finally(() => (this.wait = null))
    return this.wait
  }

  /** Something that the tray shows can be different now. */
  changed(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.draw()
    }, WAIT_MS)
  }

  /** The app quits. */
  close(): void {
    this.closed = true
    this.endWatch()
    this.remove()
  }

  private async waitForHost(): Promise<boolean> {
    for (const end = Date.now() + HOST_MS; !this.closed && Date.now() < end; await sleep(500)) {
      if (await this.ready()) return true
    }
    return false
  }

  private endWatch(): void {
    this.stopWatch?.()
    this.stopWatch = null
  }

  private remove(): void {
    this.tray?.destroy()
    this.tray = null
    this.shown = ''
  }

  private draw(): void {
    if (!this.tray) return
    const { state, summary, menu } = this.view()
    // A new menu closes the open one, so make it only for a real change.
    const next = JSON.stringify([state, menu])
    if (next === this.shown) return
    this.shown = next
    this.tray.setImage(icon(state))
    this.tray.setToolTip(summary)
    this.tray.setContextMenu(Menu.buildFromTemplate(menu))
  }
}
