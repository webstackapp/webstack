import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { boundsFor, WindowPlace, type Place } from '../../src/main/desktop/window-place'

const main = { x: 0, y: 25, width: 1440, height: 875 }
const right = { x: 1440, y: 0, width: 1920, height: 1080 }
vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ id: 1, workArea: main }), getAllDisplays: () => [{ id: 2, workArea: right }, { id: 1, workArea: main }] },
}))

const place = (x: number, y: number, width = 1000, height = 700): Place => ({ width, height, position: { x, y }, maximized: false })

describe('boundsFor', () => {
  it('uses the position if the user can see and move the window', () => {
    expect(boundsFor(place(1500, 40), [main, right])).toEqual({ x: 1500, y: 40, width: 1000, height: 700 })
    // Partly outside, and the invisible border of Windows.
    expect(boundsFor(place(-800, 25), [main])).toMatchObject({ x: -800 })
    expect(boundsFor(place(-7, 18), [main])).toMatchObject({ x: -7, y: 18 })
  })

  it.each([['a screen that is gone', 1500, 40], ['too far left', -950, 100], ['above', 100, -300], ['below', 100, 890]])('%s: no position', (_name, x, y) => {
    expect(boundsFor(place(x, y), [main])).toEqual({ width: 1000, height: 700 })
  })

  it('is not larger than the screen, and works without a position (Wayland)', () => {
    expect(boundsFor(place(5000, 0, 2500, 1300), [main])).toEqual({ width: 1440, height: 875 })
    expect(boundsFor({ ...place(0, 0), position: null }, [main])).toEqual({ width: 1000, height: 700 })
  })
})

class FakeWindow extends EventEmitter {
  bounds = { x: 10, y: 30, width: 900, height: 600 }
  minimized = false
  maximized = false
  isDestroyed = (): boolean => false
  isMinimized = (): boolean => this.minimized
  isMaximized = (): boolean => this.maximized
  isFullScreen = (): boolean => false
  getNormalBounds = (): object => this.bounds
}

describe('WindowPlace', () => {
  let dir: string
  let file: string
  let window: FakeWindow
  beforeEach(async () => {
    vi.stubEnv('XDG_SESSION_TYPE', 'x11')
    dir = await mkdtemp(join(tmpdir(), 'ws-place-'))
    file = join(dir, 'window.json')
    window = new FakeWindow()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })
  const follow = async (): Promise<WindowPlace> => {
    const p = await WindowPlace.open(file)
    p.follow(window as unknown as BrowserWindow)
    window.emit('show')
    return p
  }
  const saved = (): Promise<unknown> => readFile(file, 'utf8').then(JSON.parse, () => null)

  it('keeps the place for the next window and the next start', async () => {
    const p = await follow()
    expect([p.options(), p.maximized]).toEqual([{}, false])
    window.maximized = true
    window.emit('close')
    expect([p.options(), p.maximized]).toEqual([{ x: 10, y: 30, width: 900, height: 600 }, true])
    await p.close()
    expect(await saved()).toEqual({ width: 900, height: 600, position: { x: 10, y: 30 }, maximized: true })
    const next = await WindowPlace.open(file)
    expect([next.options(), next.maximized]).toEqual([p.options(), true])
  })

  it('writes also without a close, and ignores a minimized window', async () => {
    await follow()
    window.emit('resize')
    await vi.waitFor(async () => expect(await saved()).toMatchObject({ width: 900 }), 3000)
    window.maximized = true
    window.emit('maximize')
    await vi.waitFor(async () => expect(await saved()).toMatchObject({ maximized: true }), 3000)
    Object.assign(window, { minimized: true, maximized: false })
    window.emit('close')
    expect((await WindowPlace.open(file)).maximized).toBe(true)
  })

  it('keeps the maximized state if the window closes before it shows', async () => {
    window.maximized = true
    const p = await follow()
    window.emit('close')
    const next = new FakeWindow()
    p.follow(next as unknown as BrowserWindow)
    next.emit('close')
    expect(p.maximized).toBe(true)
    // The last write must not come during the clean-up.
    await p.close()
  })

  it('keeps the normal size of a maximized window on Wayland', async () => {
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    try {
      const p = await follow()
      window.emit('close')
      Object.assign(window, { maximized: true, bounds: { x: 0, y: 0, width: 924, height: 624 } })
      window.emit('close')
      await p.close()
      expect(await saved()).toEqual({ width: 900, height: 600, position: null, maximized: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses the usual size if the file is damaged', async () => {
    await writeFile(file, '{"width": -5}')
    expect((await WindowPlace.open(file)).options()).toEqual({})
  })
})
