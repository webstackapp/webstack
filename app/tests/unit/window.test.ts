import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openWindow, zoomStep } from '../../src/main/window'

/** Ends the load of the page. */
let load: { resolve: () => void; reject: (e: Error) => void }

class FakeWindow extends EventEmitter {
  readonly webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() }
  destroyed = false
  readonly setMenuBarVisibility = vi.fn()
  readonly show = vi.fn(() => this.emit('show'))
  isDestroyed = (): boolean => this.destroyed
  loadFile = (): Promise<void> => new Promise((resolve, reject) => (load = { resolve, reject }))
}

vi.mock('electron', () => ({ app: { isPackaged: true }, shell: {}, BrowserWindow: vi.fn(function () { return new FakeWindow() }) }))

describe('openWindow', () => {
  let window: FakeWindow
  beforeEach(() => {
    vi.useFakeTimers()
    window = openWindow('index', {}) as unknown as FakeWindow
  })
  afterEach(() => vi.useRealTimers())

  it('shows the window one time, when the page is ready', async () => {
    expect(window.show).not.toHaveBeenCalled()
    window.emit('ready-to-show')
    load.resolve()
    // The user can minimize it in this time.
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.show).toHaveBeenCalledTimes(1)
  })

  it('shows the window without `ready-to-show`', async () => {
    load.resolve()
    await vi.advanceTimersByTimeAsync(499)
    expect(window.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    window.emit('ready-to-show')
    expect(window.show).toHaveBeenCalledTimes(1)
  })

  it('does not show a window again that a second start of the app showed', async () => {
    window.show()
    load.resolve()
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.show).toHaveBeenCalledTimes(1)
  })

  it('does not touch a closed window', async () => {
    load.resolve()
    window.destroyed = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.show).not.toHaveBeenCalled()
  })

  it('shows the window when the page does not load', async () => {
    // The app writes the error to its log.
    const error = new Promise((resolve) => process.once('unhandledRejection', resolve))
    load.reject(new Error('ERR_FILE_NOT_FOUND'))
    await vi.advanceTimersByTimeAsync(500)
    expect(window.show).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
    expect(await error).toMatchObject({ message: 'ERR_FILE_NOT_FOUND' })
  })
})

describe('zoomStep', () => {
  it('knows the keys of all layouts and of the number pad', () => {
    const mac = process.platform === 'darwin'
    const press = (key: string, more = {}): number => zoomStep({ type: 'keyDown', control: !mac, meta: mac, alt: false, key, ...more })
    expect(['+', '=', '-', '0', 'a'].map((key) => press(key))).toEqual([0.5, 0.5, -0.5, 0, 0])
    expect(press('+', { type: 'keyUp' })).toBe(0)
    expect(press('+', { alt: true })).toBe(0)
    expect(press('+', { control: false, meta: false })).toBe(0)
  })
})
