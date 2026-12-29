// The config editor window (EDT-1 to EDT-9).
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { ProjectStatus } from '@shared/status'
import { launch, openSection, type Running } from './launch'

let run: Running
let user: string
test.beforeEach(async () => {
  run = await launch()
  const root = join(run.dir, 'docs')
  await mkdir(root)
  user = join(run.dir, 'data', 'config', 'projects', 'docs', 'user')
  await run.window.evaluate(
    (r) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke(
        'projects:create',
        { name: 'Docs', root: r, mode: 'static' },
      ),
    root,
  )
  await run.window.reload()
  await run.window.getByRole('link', { name: 'Docs' }).last().click()
  await openSection(run.window, 'Config files')
})
test.afterEach(() => run.close())

async function edit(name: string): Promise<Page> {
  const [editor] = await Promise.all([run.app.waitForEvent('window'), run.window.getByRole('button', { name: `Edit: ${name}` }).click()])
  await expect(editor.getByRole('textbox', { name })).toBeVisible()
  return editor
}

/** Sends an event as the core does. No build is installed, so no project can run in this test. */
const send = (status: ProjectStatus): Promise<void> =>
  run.app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('projects:status', s)), status)

const mac = process.platform === 'darwin'
const START = mac ? 'Meta+ArrowUp' : 'Control+Home'
const END = mac ? 'Meta+ArrowDown' : 'Control+End'
const NAME = 'nginx snippet: inside server block'

test('edit, save, and the error at its line', async () => {
  const editor = await edit(NAME)
  const file = join(user, 'nginx', 'server.conf')
  const code = editor.getByRole('textbox', { name: NAME })
  await expect(code).toContainText('Webstack creates this file')
  await expect(editor.getByRole('button', { name: 'Save' })).toBeDisabled()

  await code.press(END)
  await editor.keyboard.type('location /media/ {\n')
  await expect(editor.getByTestId('unsaved')).toBeVisible()
  await expect(editor).toHaveTitle(`* Docs - ${NAME}`)
  await editor.keyboard.press('ControlOrMeta+s')
  await expect(editor.getByTestId('unsaved')).toBeHidden()
  // Without nginx, there is no check.
  await expect(editor.getByRole('alert')).toContainText('The file is saved.')
  expect(await readFile(file, 'utf8')).toContain('location /media/ {\n')

  const status: ProjectStatus = {
    id: 'docs', state: 'running', parts: [], commands: [], problem: null, config_error: { message: 'unexpected end of file', file, line: 5 }, applying: false,
  }
  await send(status)
  await expect(editor.getByRole('alert')).toContainText('line 5: unexpected end of file')
  await expect(editor.getByRole('alert')).toContainText('The last valid config still runs.')
  await expect(editor.locator('.cm-lint-marker-error')).toBeVisible()
  await expect(run.window.getByText(`Config error in ${NAME}, line 5.`)).toBeVisible()
  // "Show" goes to the open window.
  await run.window.getByRole('button', { name: 'Show', exact: true }).click()
  expect(run.app.windows()).toHaveLength(2)
  await send({ ...status, config_error: null, applying: false })
  await expect(editor.locator('.cm-lint-marker-error')).toBeHidden()

  await editor.keyboard.press('ControlOrMeta+f')
  await expect(editor.getByRole('textbox', { name: 'Find' })).toBeFocused()
})

test('changes on disk (EDT-8)', async () => {
  const editor = await edit(NAME)
  const file = join(user, 'nginx', 'server.conf')
  const code = editor.getByRole('textbox', { name: NAME })
  await writeFile(file, '# one\r\n')
  await expect(code).toHaveText('# one')
  await expect(editor.getByTestId('unsaved')).toBeHidden()

  await code.press(END)
  await editor.keyboard.type('# mine')
  await writeFile(file, '# two\r\n')
  await expect(editor.getByTestId('changed')).toBeVisible()
  await expect(code).toContainText('# mine')
  await editor.getByRole('button', { name: 'Keep mine' }).click()
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(editor.getByTestId('unsaved')).toBeHidden()
  // The file keeps its line ends.
  expect(await readFile(file, 'utf8')).toBe('# one\r\n# mine')

  await editor.keyboard.type('# more')
  await writeFile(file, '# three\n')
  await editor.getByRole('button', { name: 'Load from disk' }).click()
  await expect(code).toHaveText('# three')
  await expect(editor.getByTestId('unsaved')).toBeHidden()
})

test('a close with unsaved changes asks first (EDT-9)', async () => {
  const editor = await edit(NAME)
  const file = join(user, 'nginx', 'server.conf')
  const close = (): Promise<void> =>
    run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('editor.html'))!.close())
  // The window can close before the click has its result.
  const closeWith = (page: Page, button: string): Promise<unknown> =>
    Promise.all([page.waitForEvent('close'), page.getByRole('dialog').getByRole('button', { name: button }).click().catch(() => undefined)])
  await editor.getByRole('textbox', { name: NAME }).press(END)
  await editor.keyboard.type('# mine')
  await close()
  const dialog = editor.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await close()
  await closeWith(editor, 'Save')
  expect(await readFile(file, 'utf8')).toContain('# mine')

  const again = await edit(NAME)
  await again.getByRole('textbox', { name: NAME }).press(END)
  await again.keyboard.type('# lost')
  await close()
  await closeWith(again, 'Discard')
  expect(await readFile(file, 'utf8')).not.toContain('# lost')
})

test('a quit with unsaved changes asks first, and Cancel keeps the app open', async () => {
  const editor = await edit(NAME)
  await editor.getByRole('textbox', { name: NAME }).press(END)
  await editor.keyboard.type('# mine')
  await run.app.evaluate(({ app }) => setTimeout(() => app.quit()))
  await editor.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  // A click in the Dock opens the main window again.
  await run.app.evaluate(({ app }) => app.emit('activate'))
  const mainWindows = (): Promise<number> => run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().includes('index.html')).length)
  await expect.poll(mainWindows).toBe(1)
  await run.app.evaluate(({ app }) => setTimeout(() => app.quit()))
  await editor.getByRole('dialog').getByRole('button', { name: 'Discard' }).click().catch(() => undefined)
})

test('take over the config file, compare, and return (WEB-32, EDT-6)', async () => {
  // Builds that cannot run are enough to generate a config.
  for (const name of ['nginx', 'caddy']) {
    const folder = join(run.dir, 'data', 'builds', name, '1.0.0-1')
    await mkdir(folder, { recursive: true })
    const build = { package: name, name, kind: 'server', line: '1', version: '1.0.0', revision: 1, size: 1, layout: { server: 'none' }, extensions: [] }
    await writeFile(join(folder, 'build.json'), JSON.stringify(build))
  }
  await run.restart()
  const { window } = run
  await window.getByRole('link', { name: 'Docs' }).last().click()
  await openSection(window, 'Config files')

  const [generated] = await Promise.all([
    run.app.waitForEvent('window'),
    window.getByRole('button', { name: 'View: nginx generated config' }).click(),
  ])
  await expect(generated.locator('.cm-content')).toContainText('Webstack')
  await expect(generated.getByRole('button', { name: 'Save' })).toHaveCount(0)
  await generated.locator('.cm-content').press('x')
  await expect(generated).toHaveTitle('Docs - nginx generated config (read-only)')
  const [manual] = await Promise.all([
    run.app.waitForEvent('window'),
    generated.waitForEvent('close'),
    generated.getByRole('button', { name: 'Take over the config file' }).click(),
  ])
  const code = manual.getByRole('textbox', { name: 'nginx manual config' })
  await expect(code).toContainText('The user owns this file')
  await manual.getByRole('button', { name: 'Compare with generated' }).click()
  await expect(manual.locator('.cm-changedLine')).toHaveCount(0)
  await code.press(START)
  await manual.keyboard.type('# my line\n')
  await expect(manual.locator('.cm-changedLine')).toHaveCount(1)
  await manual.getByRole('button', { name: 'End the comparison' }).click()
  await expect(manual.locator('.cm-changedLine')).toHaveCount(0)
  await manual.getByRole('button', { name: 'Save' }).click()
  await expect(manual.getByTestId('unsaved')).toBeHidden()

  // The project screen reads the project again when it gets the focus.
  await window.evaluate(() => (globalThis as unknown as { dispatchEvent(e: Event): boolean }).dispatchEvent(new Event('focus')))
  await openSection(window, 'Web server')
  await expect(window.getByText('You own the config file of the server')).toBeVisible()
  await expect(window.getByLabel('Public folder')).toBeDisabled()
  await openSection(window, 'Config files')
  await window.getByRole('button', { name: 'Return to managed config' }).click()
  await expect(window.getByRole('button', { name: 'Take over the config file' })).toBeVisible()
  await openSection(window, 'Web server')
  await expect(window.getByLabel('Public folder')).toBeEnabled()
  expect(await readFile(join(user, 'nginx', 'manual.conf'), 'utf8')).toMatch(/^# my line\n/)
})
