// The app without its window: close, start again, quit (APP-10 to APP-14).
import { spawn } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { IpcChannel, IpcInvokeMap } from '../../src/shared/ipc'
import { launch, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
})
test.afterEach(() => run.close())

const call = <C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<IpcInvokeMap[C]['result']> =>
  run.window.evaluate(
    ([c, a]) => (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke(c, ...a),
    [channel, args] as const,
  ) as Promise<IpcInvokeMap[C]['result']>

/** Answers each message box with the button `response`, and counts them. */
const answer = (response: number): Promise<void> =>
  run.app.evaluate(({ dialog }, response) => {
    const g = globalThis as { asked?: string[] }
    g.asked = []
    dialog.showMessageBox = (...args: unknown[]) => {
      const { message, detail } = args.at(-1) as Electron.MessageBoxOptions
      g.asked!.push(`${message}\n${detail}`)
      return Promise.resolve({ response, checkboxChecked: false })
    }
  }, response)
const asked = (): Promise<string[]> => run.app.evaluate(() => (globalThis as { asked?: string[] }).asked ?? [])
const windows = (): Promise<number> => run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
const closeWindow = (): Promise<void> => run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
const startAgain = async (): Promise<void> => {
  const [exe, ...args] = await run.app.evaluate(() => [process.execPath, ...process.argv.slice(1)])
  const second = spawn(exe!, args, { cwd: run.dir, stdio: 'ignore' })
  await new Promise((resolve) => second.once('exit', resolve))
}

/** A process of a stopped project. It needs no build. */
async function startSomething(): Promise<void> {
  const root = join(run.dir, 'docs')
  await mkdir(root)
  await call('projects:create', { name: 'Docs', root, mode: 'static' })
  const base = { env: [], cwd: '', restart: { policy: 'never' as const, max_retries: 0 }, stop_timeout_s: 5, serves_http: null }
  const wait = `"${process.execPath}" -e "setInterval(() => {}, 1000)"`
  expect(await call('projects:update', 'docs', { commands: [{ ...base, id: 'wait', name: 'Wait', kind: 'process', cmd: wait, autostart: true }] })).toMatchObject({ ok: true })
  expect(await call('commands:start', 'docs', 'wait')).toMatchObject({ ok: true })
  await expect.poll(async () => (await call('projects:statuses'))[0]!.commands[0]!.state).toBe('running')
}

test('the app continues when the window closes, and a new start opens the window (APP-11, APP-13)', async () => {
  test.skip(process.platform === 'linux', 'The test computer has no tray. See the next test.')
  await closeWindow()
  await expect.poll(windows).toBe(0)
  const opened = run.app.waitForEvent('window')
  if (process.platform === 'darwin') await run.app.evaluate(({ app }) => void app.emit('activate'))
  else await startAgain()
  run.window = await opened
  await expect(run.window.getByRole('heading', { name: 'Webstack' })).toBeVisible()
})

test('without a tray, the window is minimized and the note shows one time (APP-14)', async () => {
  test.skip(process.platform !== 'linux')
  // The user had a tray before, and saw its note.
  await call('settings:update', { general: { close_note: true } })
  await answer(0)
  await run.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as { minimized?: number }
    g.minimized = 0
    // The test has no window manager, which would minimize the window.
    BrowserWindow.getAllWindows()[0]!.minimize = () => void g.minimized!++
  })
  const minimized = (): Promise<number> => run.app.evaluate(() => (globalThis as { minimized?: number }).minimized!)
  await closeWindow()
  await expect.poll(minimized).toBe(1)
  await closeWindow()
  await expect.poll(minimized).toBe(2)
  expect(await windows()).toBe(1)
  expect(await asked()).toEqual([expect.stringContaining('gnome-shell-extension-appindicator')])
  expect(JSON.parse(await readFile(join(run.dir, 'data', 'settings.json'), 'utf8'))).toMatchObject({ general: { no_tray_note: true } })
})

test('Linux shows no menu bar', async () => {
  const menuBar = await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMenuBarVisible())
  if (process.platform === 'linux') expect(menuBar).toBe(false)
})

test('the app asks before it stops something, also when the window closes (APP-11)', async () => {
  await startSomething()

  await answer(1)
  await run.app.evaluate(({ app }) => app.quit())
  await expect.poll(asked).toEqual(['Quit Webstack?\nThis will stop:\nDocs: Wait'])
  expect(await windows()).toBe(1)

  await call('settings:update', { general: { close_to_tray: false } })
  await closeWindow()
  await expect.poll(asked).toHaveLength(2)
  expect(await windows()).toBe(1)

  await answer(0)
  const closed = run.app.waitForEvent('close')
  await closeWindow().catch(() => undefined)
  await closed
})

test('the question comes to the front again, and the window does not cover it (APP-11)', async () => {
  await startSomething()
  await run.app.evaluate(({ dialog }) => {
    const g = globalThis as { asked?: string[]; answer?: (response: number) => void }
    g.asked = []
    dialog.showMessageBox = (...args: unknown[]) =>
      new Promise((resolve) => {
        g.asked!.push(args.length === 2 ? 'on the window' : 'alone')
        g.answer = (response) => resolve({ response, checkboxChecked: false })
        ;(args.at(-1) as Electron.MessageBoxOptions).signal!.addEventListener('abort', () => g.answer!(1))
      })
  })
  const quit = (): Promise<void> => run.app.evaluate(({ app }) => app.quit())
  // The window is closed, and the app runs in the tray.
  await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy())
  await quit()
  await expect.poll(asked).toEqual(['alone'])
  // On macOS, a signal cannot close a question without a window: the same question stays open.
  const alone = process.platform === 'darwin' ? ['alone'] : ['alone', 'alone', 'alone']
  await startAgain()
  await expect.poll(asked).toEqual(alone.slice(0, 2))
  expect(await windows()).toBe(0)
  await quit()
  await expect.poll(asked).toEqual(alone)
  // The user cancels, and wanted to see the window.
  await run.app.evaluate(() => (globalThis as { answer?: (response: number) => void }).answer!(1))
  await expect.poll(windows).toBe(1)
  await quit()
  await expect.poll(asked).toEqual([...alone, 'on the window'])
  await run.app.evaluate(() => (globalThis as { answer?: (response: number) => void }).answer!(1))
})

test('a signal of the system ends the app without a question', async () => {
  test.skip(process.platform === 'win32', 'Windows has no signals.')
  await startSomething()
  await answer(1)
  const closed = run.app.waitForEvent('close')
  run.app.process().kill('SIGTERM')
  await closed
})

test('the general settings of the app', async () => {
  const { window } = run
  await window.getByRole('link', { name: 'Settings' }).click()
  const port = window.getByRole('checkbox', { name: 'The ports for the browser are in use' })
  await expect(port).toBeChecked()
  await port.click()
  const keep = window.getByRole('switch', { name: 'Continue when the window closes' })
  await expect(keep).toBeChecked()
  await keep.click()
  await window.getByLabel('When Webstack starts').click()
  await window.getByRole('option', { name: 'Start the projects that ran before' }).click()
  await expect
    .poll(() => readFile(join(run.dir, 'data', 'settings.json'), 'utf8').then(JSON.parse, () => null))
    .toMatchObject({ general: { close_to_tray: false, start_projects: 'previous' }, notifications: { project: true, port: false } })
})

test('the app starts at login (APP-12)', async () => {
  test.skip(!process.env.WEBSTACK_EXE || process.platform === 'darwin', 'Only an installed app has the setting. macOS keeps the entry of a removed app.')
  // Linux keeps the setting in a file. The test must not change the one of this computer.
  if (process.platform === 'linux') await run.app.evaluate((_, dir) => void (process.env['XDG_CONFIG_HOME'] = dir), run.dir)
  await run.window.getByRole('link', { name: 'Settings' }).click()
  const login = run.window.getByRole('switch', { name: 'Start Webstack when you sign in' })
  await expect(login).not.toBeChecked()
  try {
    await login.click()
    await expect(login).toBeChecked()
    expect(await call('login-item:get')).toBe(true)
    await run.window.getByRole('link', { name: 'System' }).click()
    await run.window.getByRole('button', { name: 'Remove all system changes' }).click()
    await expect(run.window.getByRole('dialog').getByText('The start of Webstack when you sign in')).toBeVisible()
  } finally {
    await call('login-item:set', false)
  }
  expect(await call('login-item:get')).toBe(false)
})

test('a notification shows while the window is minimized, and a click opens its screen (LOG-5)', async () => {
  const { app, window } = run
  const root = join(run.dir, 'docs')
  await mkdir(root)
  await call('projects:create', { name: 'Docs', root, mode: 'php', php_line: '8.3' })
  await window.reload()
  await app.evaluate(({ BrowserWindow, Notification }) => {
    const g = globalThis as { notes?: Electron.Notification[] }
    g.notes = []
    Notification.isSupported = () => true
    Notification.prototype.show = function (this: Electron.Notification) {
      g.notes!.push(this)
    }
    const main = BrowserWindow.getAllWindows()[0]!
    // The test can have no window manager.
    main.isMinimized = () => true
    main.restore = () => void (main.isMinimized = () => false)
  })
  const notes = (): Promise<[string, string][]> =>
    app.evaluate(() => (globalThis as { notes?: Electron.Notification[] }).notes!.map((n): [string, string] => [n.title, n.body]))
  // The build is not installed.
  expect(await call('projects:start', 'docs')).toMatchObject({ ok: false })
  await expect.poll(notes).toEqual([['Docs has a problem', 'PHP 8.3 is not installed.']])
  await app.evaluate(() => void (globalThis as { notes?: Electron.Notification[] }).notes![0]!.emit('click'))
  await expect(window.getByRole('heading', { name: 'Docs' })).toBeVisible()

  // The user sees the window now.
  expect(await call('projects:start', 'docs')).toMatchObject({ ok: false })
  await window.waitForTimeout(4000)
  expect(await notes()).toHaveLength(1)
})

test('the app ends without a crash when systemd ends all its processes', async () => {
  test.skip(process.platform !== 'linux')
  const main = run.app.process()
  const ended = new Promise((resolve) => main.once('exit', (code, signal) => resolve(signal)))
  await run.app.evaluate(({ app }) => {
    for (const { pid } of app.getAppMetrics()) process.kill(pid, 'SIGTERM')
  }).catch(() => undefined)
  // Not SIGTRAP, which makes a core dump.
  expect(await ended).toBe('SIGKILL')
  expect(await readFile(join(run.dir, 'data/logs/app/app.log'), 'utf8')).toContain('The system ends the processes of the app.')
})

test('the app gets no dictionary of the spell checker (UPD-4)', async () => {
  test.skip(process.platform === 'darwin', 'macOS uses the spell checker of the system.')
  expect(await run.app.evaluate(({ session }) => session.defaultSession.getSpellCheckerLanguages())).toEqual([])
})

test('the window opens with its last size', async () => {
  // The desktop can ignore a size that comes while the window opens.
  await expect.poll(async () => {
    await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 40, y: 50, width: 910, height: 610 }))
    return readFile(join(run.dir, 'data/run/window.json'), 'utf8').then(JSON.parse, () => null)
  }).toMatchObject({ width: 910, height: 610, maximized: false })
  await run.restart()
  const bounds = await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getNormalBounds())
  expect(bounds).toMatchObject({ width: 910, height: 610 })
})

test('the licence, the privacy text, the libraries of the app and their licences (APP-36)', async () => {
  const { window, app } = run
  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('link', { name: 'About' }).click()
  await window.getByRole('button', { name: 'Show the licence of Webstack' }).click()
  const licence = window.getByRole('dialog', { name: 'Licence of Webstack' })
  await expect(licence).toContainText('Permission is hereby granted')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'licence.png') })
  await licence.getByRole('button', { name: 'Close' }).click()
  await window.getByRole('button', { name: 'Show the privacy text' }).click()
  const privacy = window.getByRole('dialog', { name: 'Privacy' })
  await expect(privacy.getByRole('listitem')).toHaveCount(3)
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'privacy.png') })
  await privacy.getByRole('button', { name: 'Close' }).click()
  await window.getByRole('button', { name: 'Show the licences' }).click()
  const dialog = window.getByRole('dialog', { name: 'Licences' })
  await dialog.getByRole('tab', { name: 'Libraries of Webstack' }).click()
  // One from each list: the renderer, the main process, the companion and the installers.
  for (const name of ['pinia', 'semver', 'rustls', 'electron-builder']) await expect(dialog.getByRole('button', { name: new RegExp(`^${name} \\d`) })).toBeVisible()
  // Each tab opens at its top.
  await dialog.getByRole('listitem').last().scrollIntoViewIfNeeded()
  await dialog.getByRole('tab', { name: 'Installed programs' }).click()
  await dialog.getByRole('tab', { name: 'Libraries of Webstack' }).click()
  await expect(dialog.getByPlaceholder('Filter by name or licence')).toBeInViewport()
  await dialog.getByPlaceholder('Filter by name or licence').fill('pinia')
  await expect(dialog.getByRole('listitem')).toHaveCount(1)
  await dialog.getByRole('button', { name: /^pinia/ }).click()
  await expect(dialog.getByLabel('Show the licence texts of pinia')).toContainText('Permission is hereby granted')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'licences-libraries.png') })
  const opened = app.waitForEvent('window')
  await dialog.getByRole('button', { name: 'Electron and Chromium' }).click()
  const page = await opened
  await expect.poll(() => page.url()).toContain('LICENSES.chromium.html')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
})
