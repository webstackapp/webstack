// The move of the data folder (DATA-4).
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launch, untilClosed, type Running } from './launch'

let run: Running
test.afterEach(() => run.close())

/** The window of the move closes when the main window opens. */
const page = async (name: 'index' | 'move'): Promise<Page> => {
  const find = (): Page | undefined => run.app.windows().find((w) => !w.isClosed() && w.url().includes(`${name}.html`))
  await expect.poll(() => !!find(), { timeout: 20_000 }).toBe(true)
  return find()!
}
const shot = async (window: Page, name: string): Promise<void> => {
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}.png`) })
}
const openDisk = async (): Promise<Page> => {
  const window = await page('index')
  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('navigation', { name: 'Settings of the app' }).getByRole('link', { name: 'Disk space' }).click()
  return window
}
const saved = async (): Promise<unknown> => JSON.parse(await readFile(join(run.dir, 'profile/data-folder.json'), 'utf8'))

test('moves the data folder to a different disk', async () => {
  run = await launch({ WEBSTACK_DATA: '' })
  const { app, dir } = run
  const old = join(dir, 'data')
  const target = join(dir, 'other disk')
  await mkdir(join(old, 'data/mysql-1'), { recursive: true })
  await writeFile(join(old, 'data/mysql-1/table'), Buffer.alloc(3_000_000, 'a'))
  await app.evaluate(({ app, dialog }, folder) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [folder] })
    // The test starts the app again itself.
    app.relaunch = () => undefined
    if (process.platform === 'linux') process.execPath = '/bin/true'
  }, target)

  const window = await openDisk()
  await window.getByRole('button', { name: 'Move the data folder' }).click()
  const question = window.getByRole('dialog', { name: 'Move the data folder?' })
  await expect(question).toContainText(target)
  await shot(window, 'move-question')
  await untilClosed(run, () => question.getByRole('button', { name: 'Move', exact: true }).click())
  expect(await saved()).toMatchObject({ path: old, move: { to: target } })

  await run.restart()
  const next = await openDisk()
  await expect(next.getByText(target, { exact: true })).toBeVisible()
  expect((await readFile(join(target, 'data/mysql-1/table'))).length).toBe(3_000_000)
  await expect.poll(() => existsSync(old), { timeout: 20_000 }).toBe(false)
  await expect.poll(saved).toEqual({ schema: 1, path: target })
})

test('a move waits for its disk, or the user keeps the old folder', async () => {
  run = await launch({ WEBSTACK_DATA: '' })
  const { dir } = run
  const old = join(dir, 'data')
  const target = join(dir, 'disk/Folder with a long name/webstack')
  const pending = async (): Promise<void> => {
    await run.quit()
    await mkdir(target, { recursive: true })
    await writeFile(join(target, '.webstack-move'), '')
    await rename(join(dir, 'disk'), join(dir, 'away'))
    await writeFile(join(dir, 'profile/data-folder.json'), JSON.stringify({ schema: 1, path: old, move: { to: target, commands: false } }))
    await run.restart()
  }
  await pending()
  let window = await page('move')
  await expect(window.getByRole('alert')).toContainText('connect the disk')
  // The user sees all of it without a scroll.
  expect(await window.getByRole('alert').evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0)
  await shot(window, 'move-failed')
  // A quit does not change the plan.
  await untilClosed(run, () => window.close())
  expect(await saved()).toMatchObject({ path: old, move: { to: target } })
  await run.restart()
  window = await page('move')
  await window.getByRole('button', { name: 'Keep the old folder' }).click()
  await expect((await page('index')).getByText('No projects yet.')).toBeVisible()
  expect(await saved()).toEqual({ schema: 1, path: old })

  await run.quit()
  await rename(join(dir, 'away'), join(dir, 'disk'))
  await pending()
  window = await page('move')
  await expect(window.getByRole('alert')).toBeVisible()
  await rename(join(dir, 'away'), join(dir, 'disk'))
  await window.getByRole('button', { name: 'Try again' }).click()
  await expect((await page('index')).getByText('No projects yet.')).toBeVisible()
  expect(existsSync(join(target, 'settings.json'))).toBe(true)
  expect(existsSync(join(target, '.webstack-move'))).toBe(false)
})
