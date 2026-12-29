// Start, stop and project states in the window (PRJ-30, PRJ-37, PRJ-40).
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { IpcEventMap } from '@shared/ipc'
import { launch, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
  await mkdir(join(run.dir, 'docs'))
  await run.window.evaluate(
    (root) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke(
        'projects:create',
        { name: 'Docs', root, mode: 'static' },
      ),
    join(run.dir, 'docs'),
  )
  await run.window.reload()
})
test.afterEach(() => run.close())

/** The state of the project. The other notice says which builds are missing. */
const notice = (window: Page): Locator => window.getByRole('main').getByRole('status').filter({ hasNotText: 'Not installed:' })

/** Sends an event as the core does. No build is installed, so no project can run in this test. */
const send = <E extends keyof IpcEventMap>(event: E, value: IpcEventMap[E]): Promise<void> =>
  run.app.evaluate(({ BrowserWindow }, [e, v]) => BrowserWindow.getAllWindows()[0]!.webContents.send(e as string, v), [event, value] as const)

test('a start that fails shows the reason', async () => {
  const { window } = run
  await window.getByRole('link', { name: 'Docs' }).last().click()
  await window.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(notice(window)).toContainText('is not installed')
  await expect(window.getByTestId('state')).toContainText('Stopped')
})

test('the keyboard reaches the start button of a project in the side bar', async () => {
  const { window } = run
  const bar = window.getByRole('navigation', { name: 'Main' })
  const start = bar.getByRole('button', { name: 'Start Docs' })
  await expect(start).toHaveCSS('opacity', '0')
  await bar.getByRole('link', { name: 'All projects' }).focus()
  await window.keyboard.press('Tab')
  await expect(bar.getByRole('link', { name: 'Docs' })).toBeFocused()
  await window.keyboard.press('Tab')
  await expect(start).toBeFocused()
  await expect(start).toHaveCSS('opacity', '1')
})

test('the screens follow the state of the project and the router', async () => {
  const { window } = run
  const row = window.getByRole('row').filter({ hasText: 'docs.test' })
  await send('projects:status', { id: 'docs', state: 'starting', parts: [], commands: [], problem: null, config_error: null, applying: false })
  await expect(row).toContainText('Starting')
  await expect(row.getByRole('button', { name: 'Start' })).toBeDisabled()

  const server = { id: 'project:docs/nginx', name: 'nginx' }
  await send('projects:status', { id: 'docs', state: 'running', parts: [{ ...server, ok: true, detail: null }], commands: [], problem: null, config_error: null, applying: false })
  await send('router:status', { state: 'running', http: 8080, https: 8443, detail: null })
  await expect(row.getByRole('button', { name: 'Stop' })).toBeEnabled()
  await expect(window.getByText('1 project: 1 running')).toBeVisible()

  await row.getByRole('link', { name: 'Docs' }).click()
  // The URL has the port that the router uses (WEB-3).
  await expect(window.getByRole('button', { name: 'https://docs.test:8443/', exact: true })).toBeVisible()
  await send('projects:status', { id: 'docs', state: 'degraded', parts: [{ ...server, ok: false, detail: 'Stopped with exit code 1.' }], commands: [], problem: null, config_error: null, applying: false })
  await expect(window.getByTestId('state')).toContainText('Problem')
  await expect(notice(window)).toContainText('nginx: Stopped with exit code 1.')
  await expect(window.getByRole('button', { name: 'Restart' })).toBeVisible()
  // It starts again without the user.
  await expect(window.getByRole('button', { name: 'Start again: nginx' })).toBeHidden()
  await send('projects:status', { id: 'docs', state: 'degraded', parts: [{ ...server, ok: false, ended: true, detail: 'Stopped with exit code 1.' }], commands: [], problem: null, config_error: null, applying: false })
  await window.getByRole('button', { name: 'Start again: nginx' }).click()
  // The core tries it, and nginx is not installed.
  await expect(notice(window)).toContainText('is not installed')
  await send('projects:status', {
    id: 'docs', state: 'running', parts: [{ ...server, ok: true, detail: null }], commands: [], problem: null,
    config_error: { message: 'unexpected "}"', file: '/data/server.conf', line: 5 }, applying: true,
  })
  await expect(notice(window)).toContainText('Config error in /data/server.conf, line 5.')
  await expect(window.getByText('Applying the new settings')).toBeVisible()

  await send('projects:status', { id: 'docs', state: 'starting', parts: [], commands: [], problem: null, config_error: null, applying: false, slow: true })
  await expect(notice(window)).toContainText('Windows possibly checks a new program')
  await send('projects:status', { id: 'docs', state: 'running', parts: [], commands: [], problem: null, config_error: null, applying: false, slow: false })
  await expect(notice(window)).toBeHidden()

  await send('router:status', { state: 'failed', http: null, https: null, detail: 'Port 443 is in use by httpd (process 7).' })
  await expect(window.getByText('Port 443 is in use by httpd').first()).toBeVisible()
  await expect(window.getByRole('button', { name: 'Try again' })).toBeVisible()
})

test('the quick switcher opens a project and a screen from the keyboard (APP-4)', async () => {
  const { window } = run
  const goTo = async (words: string, name: string): Promise<void> => {
    await window.keyboard.press('ControlOrMeta+k')
    await expect(window.getByRole('dialog').getByRole('textbox')).toBeFocused()
    await window.keyboard.type(words)
    await expect(window.getByRole('option')).toHaveCount(1)
    // The pointer can be anywhere.
    await window.getByRole('option').hover()
    await window.mouse.move(1, 1)
    await expect(window.getByRole('option', { name })).toHaveAttribute('data-highlighted')
    await window.keyboard.press('Enter')
  }
  await expect(window.getByRole('link', { name: 'Docs' }).first()).toBeVisible()
  await goTo('docs', 'Docs')
  await expect(window.getByRole('heading', { name: 'Docs' })).toBeVisible()
  await goTo('runtimes', 'Runtimes')
  await expect(window.getByRole('heading', { name: 'Runtimes' })).toBeVisible()
})

test('"Stop all" asks first', async () => {
  const { window } = run
  await expect(window.getByRole('button', { name: 'Stop all' })).toBeDisabled()
  await send('projects:status', { id: 'docs', state: 'running', parts: [], commands: [], problem: null, config_error: null, applying: false })
  await window.getByRole('button', { name: 'Stop all' }).click()
  await expect(window.getByRole('dialog')).toContainText('1 project stops.')
  await expect(window.getByRole('button', { name: 'Cancel' })).toBeFocused()
})

test('on Windows 10, a note shows until the user closes it', async () => {
  const { window, app } = run
  const text = 'it is tested only on Windows 11'
  await expect(window.getByText(text)).toBeHidden()
  const info = await window.evaluate(() => (globalThis as unknown as { webstack: { invoke(c: string): Promise<object> } }).webstack.invoke('app:info'))
  await app.evaluate(({ ipcMain }, value) => {
    ipcMain.removeHandler('app:info')
    ipcMain.handle('app:info', () => value)
  }, { ...info, windows_10: true })
  await window.reload()
  await expect(window.getByText(text)).toBeVisible()
  await window.getByRole('status').filter({ hasText: text }).getByRole('button', { name: 'Close' }).click()
  await expect(window.getByText(text)).toBeHidden()
  await window.reload()
  await expect(window.getByRole('link', { name: 'Docs' }).last()).toBeVisible()
  await expect(window.getByText(text)).toBeHidden()
})
