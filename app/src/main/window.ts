// The windows of the app. Each one has the same limits (NFR-6).
import { dirname, join } from 'node:path'
import { app, BrowserWindow, session, shell, type BrowserWindowConstructorOptions, type Input, type WebFrameMain } from 'electron'
import { AppError } from '@shared/result'

export type Page = 'index' | 'editor' | 'move'

/** A loaded page has this time to become ready. */
const READY_MS = 500

/** The desktop minimizes a window only after it is on the screen. No event tells this. */
const MINIMIZE_MS = 50
const MINIMIZE_TRIES = 40

/** After this time, the desktop has given a new window its place. */
const MAXIMIZE_MS = 100

/** The desktop gives the focus to a window in this time. */
const FOCUS_MS = 300

function rendererUrl(): string | null {
  return !app.isPackaged && process.env['ELECTRON_RENDERER_URL'] ? process.env['ELECTRON_RENDERER_URL'] : null
}

export interface OpenOptions {
  query?: Record<string, string>
  /** The route of the first screen. */
  route?: string
  /** The window shows only in the task bar. */
  minimized?: boolean
  /** The window fills the screen. The bounds in the options are those after that. */
  maximized?: boolean
}

/**
 * On Windows and Linux, Chromium downloads the dictionary of its spell checker
 * from Google at the start, also if the spell checker is off. Without a language,
 * it does not (UPD-4). macOS uses the spell checker of the system.
 */
export function stopSpellCheckDownload(): void {
  if (process.platform !== 'darwin') session.defaultSession.setSpellCheckerLanguages([])
}

/** The app cannot read or set the position of a window there. */
export const isWayland = (): boolean => process.platform === 'linux' && process.env['XDG_SESSION_TYPE'] === 'wayland'

/**
 * The menu knows the keys for the zoom only on some keyboard layouts, and not
 * those of the number pad.
 */
export function zoomStep({ type, control, meta, alt, key }: Pick<Input, 'type' | 'control' | 'meta' | 'alt' | 'key'>): number {
  const command = process.platform === 'darwin' ? meta && !control : control && !meta
  if (type !== 'keyDown' || !command || alt) return 0
  return ['+', '='].includes(key) ? 0.5 : key === '-' ? -0.5 : 0
}

/** Opens a page of the app. The window shows when the page is ready. */
export function openWindow(page: Page, options: BrowserWindowConstructorOptions, { query = {}, route = '/', minimized = false, maximized = false }: OpenOptions = {}): BrowserWindow {
  const window = new BrowserWindow({
    ...options,
    show: false,
    title: 'Webstack',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  // The menu bar of Electron has the colours of GTK, also after a change of the
  // desktop. The shortcuts of the menu work without it.
  if (process.platform === 'linux') window.setMenuBarVisibility(false)
  window.webContents.on('before-input-event', (event, input) => {
    const step = zoomStep(input)
    if (!step) return
    event.preventDefault()
    window.webContents.zoomLevel += step
  })
  // Only the first time: after that, the user decides if the window shows.
  let shown = false
  const show = (): void => {
    if (shown || window.isDestroyed()) return
    if (minimized) return showMinimized(window, maximized)
    if (maximized && !isWayland()) window.maximize()
    window.show()
    if (maximized && isWayland()) maximizeLater(window)
  }
  window.once('show', () => (shown = true))
  window.once('ready-to-show', show)

  // External links open in the default browser, never in the app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event) => event.preventDefault())

  const dev = rendererUrl()
  const loading = dev
    ? window.loadURL(`${new URL(`${page}.html`, dev).href}?${new URLSearchParams(query).toString()}#${route}`)
    : window.loadFile(join(__dirname, `../renderer/${page}.html`), { query, hash: route })
  // On Wayland, `ready-to-show` sometimes does not occur. It also does not
  // occur for a page that does not load. The app must not run without a window.
  void loading.finally(() => setTimeout(show, READY_MS))
  return window
}

/**
 * GNOME on Wayland selects the place for "restore" when the window comes on the
 * screen. For a window that is maximized at that time, a part is outside the screen.
 */
function maximizeLater(window: BrowserWindow): void {
  setTimeout(() => {
    if (!window.isDestroyed()) window.maximize()
  }, MAXIMIZE_MS)
}

/** Opens the window in the task bar. GNOME ignores `minimize` for a window that it did not show. */
function showMinimized(window: BrowserWindow, maximized: boolean): void {
  const later = maximized && isWayland()
  // `maximize` also shows the window, and does not give it the focus.
  if (maximized && !later) window.maximize()
  else window.showInactive()
  if (later) maximizeLater(window)
  let tries = 0
  const minimize = (): void => {
    const timer = setInterval(() => {
      if (window.isDestroyed() || window.isMinimized() || ++tries > MINIMIZE_TRIES) return clearInterval(timer)
      window.minimize()
    }, MINIMIZE_MS)
  }
  // A window that is minimized too early does not get the size of the screen.
  setTimeout(minimize, later ? 3 * MAXIMIZE_MS : 0)
}

export function focusWindow(window: BrowserWindow): void {
  const minimized = window.isMinimized()
  if (minimized) window.restore()
  if (minimized && process.platform === 'linux') return reopen(window)
  window.show()
  window.focus()
  // On Wayland, the app does not know that the desktop minimized the window, and the desktop can ignore `focus`.
  if (!isWayland()) return
  setTimeout(() => {
    if (!window.isDestroyed() && window.isVisible() && !window.isFocused()) reopen(window)
  }, FOCUS_MS)
}

/** On Wayland, only the desktop can restore a window. A window that opens again comes to the front. */
function reopen(window: BrowserWindow): void {
  const maximized = window.isMaximized()
  window.hide()
  if (maximized && isWayland()) {
    window.unmaximize()
    window.show()
    maximizeLater(window)
    return window.focus()
  }
  window.show()
  if (maximized) {
    window.maximize()
    return window.focus()
  }
  // Electron tells the desktop the size without the shadow only after a change. Without it, the desktop
  // counts the shadow as a part of the window, which becomes larger each time.
  const bounds = window.getNormalBounds()
  window.setBounds({ ...bounds, width: bounds.width + 1 })
  window.setBounds(bounds)
  window.focus()
}

/** Shows a file that is a part of Electron. The page has no scripts and no access to the app. */
export async function openElectronLicences(): Promise<void> {
  // electron-builder moves the file on macOS only.
  const folder = process.platform !== 'darwin' ? dirname(process.execPath) : app.isPackaged ? process.resourcesPath : join(process.execPath, '../../../..')
  const window = new BrowserWindow({
    width: 860,
    height: 640,
    title: 'Webstack',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  })
  if (process.platform === 'linux') window.setMenuBarVisibility(false)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // Its links to other pages do not open, but those in the page do.
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  try {
    await window.loadFile(join(folder, 'LICENSES.chromium.html'))
  } catch (e) {
    window.destroy()
    throw new AppError('NOT_FOUND', `Webstack cannot open the licences: ${(e as Error).message}`)
  }
}

/** The frame shows a page of the app. */
export function isAppPage(frame: WebFrameMain): boolean {
  const url = new URL(frame.url)
  const dev = rendererUrl()
  return dev ? url.origin === new URL(dev).origin : url.protocol === 'file:'
}
