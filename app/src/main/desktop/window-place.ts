// The size, the position and the maximized state of the main window.
import { readFile } from 'node:fs/promises'
import { screen, type BrowserWindow, type BrowserWindowConstructorOptions, type Rectangle } from 'electron'
import { z } from 'zod'
import { writeJson } from '../storage/json-file'
import { isWayland } from '../window'

/** The file is written this time after the last change. */
const WAIT_MS = 500

/** This part of the title bar must be on a screen, so that the user can move the window. */
const VISIBLE_WIDTH = 100
const VISIBLE_HEIGHT = 30
/** On Windows, the invisible border of a window can be outside the screen. */
const BORDER = 10

const placeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Null: the desktop does not tell the position (Wayland). */
  position: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
  maximized: z.boolean(),
})
export type Place = z.infer<typeof placeSchema>

/**
 * The bounds for a new window. `areas` has the usable part of each screen, the
 * primary one first. A screen can be gone, or have a different size now. Without
 * a position, the system selects one.
 */
export function boundsFor({ width, height, position }: Place, areas: Rectangle[]): { width: number; height: number; x?: number; y?: number } {
  const on = position && areas.find((a) => {
    const visible = Math.min(position.x + width, a.x + a.width) - Math.max(position.x, a.x)
    return visible >= VISIBLE_WIDTH && position.y >= a.y - BORDER && position.y <= a.y + a.height - VISIBLE_HEIGHT
  })
  if (on) return { width, height, ...position }
  const [primary] = areas
  return primary ? { width: Math.min(width, primary.width), height: Math.min(height, primary.height) } : { width, height }
}

export class WindowPlace {
  private last: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly file: string,
    private place: Place | null,
  ) {}

  static async open(file: string): Promise<WindowPlace> {
    // Without a good file, the window has its usual size.
    const place = await readFile(file, 'utf8').then((s) => placeSchema.parse(JSON.parse(s))).catch(() => null)
    return new WindowPlace(file, place)
  }

  get maximized(): boolean {
    return this.place?.maximized ?? false
  }

  /** The options for a new window. Empty: the window has its usual size. */
  options(): BrowserWindowConstructorOptions {
    if (!this.place) return {}
    const primary = screen.getPrimaryDisplay()
    const others = screen.getAllDisplays().filter((d) => d.id !== primary.id)
    return boundsFor(this.place, [primary, ...others].map((d) => d.workArea))
  }

  /** Keeps what the user does with the window. The system can end the app without a `close`. */
  follow(window: BrowserWindow): void {
    let timer: NodeJS.Timeout | undefined
    const later = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => this.read(window), WAIT_MS)
    }
    // Before that, a window for a maximized place is not maximized.
    window.once('show', () => {
      window.on('resize', later)
      window.on('move', later)
      window.on('maximize', later)
      window.on('unmaximize', later)
      window.on('close', () => this.read(window))
      later()
    })
    window.on('closed', () => clearTimeout(timer))
  }

  /** The last change is in the file. */
  async close(): Promise<void> {
    await this.last
  }

  private read(window: BrowserWindow): void {
    // In these states, the window does not tell if it is maximized after them.
    if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return
    const { x, y, width, height } = window.getNormalBounds()
    const maximized = window.isMaximized()
    // On Wayland, a maximized window tells a size that is too large.
    const place: Place = isWayland() && maximized && this.place ? { ...this.place, maximized } : { width, height, position: isWayland() ? null : { x, y }, maximized }
    if (JSON.stringify(place) === JSON.stringify(this.place)) return
    this.place = place
    this.last = this.last.then(() => writeJson(this.file, place)).catch(() => undefined)
  }
}
