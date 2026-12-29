// The choice of the data folder at the first start (DATA-4).
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launch, untilClosed, type Running } from './launch'

let run: Running
test.afterEach(() => run.close())

const shot = async (name: string): Promise<void> => {
  if (process.env.SCREENSHOT_DIR) await run.window.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}.png`) })
}
/** The user selects this folder in the dialog of the system. */
const answer = (path: string): Promise<void> =>
  run.app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [folder] })
  }, path)

/** What is still in the folder, with the log, which says why. */
const rest = async (dir: string): Promise<string[]> => {
  if (!existsSync(dir)) return []
  return [dir, ...(await readdir(dir, { recursive: true })), await readFile(join(dir, 'logs/app/app.log'), 'utf8').catch(() => 'no log')]
}

test('the user selects a data folder at the first start', async () => {
  test.setTimeout(60_000)
  run = await launch({ WEBSTACK_DATA: '' }, { setup: true })
  const { app, dir } = run
  const old = join(dir, 'data')
  const change = run.window.getByRole('button', { name: 'Select a different folder' })
  await expect(run.window.getByText(`in ${old}.`)).toBeVisible()
  // The supervisor makes the CA, which must not stay in the old folder.
  await expect.poll(() => existsSync(join(old, 'ca/root-key.pem')), { timeout: 20_000 }).toBe(true)

  await answer(old)
  await change.click()
  await expect(run.window.getByRole('alert')).toContainText('already uses the folder')
  await shot('data-folder-error')

  // A folder with other files: Webstack makes its own folder there.
  const disk = join(dir, 'my disk')
  await mkdir(disk)
  await writeFile(join(disk, 'a.txt'), '')
  const path = join(disk, process.platform === 'linux' ? 'webstack' : 'Webstack')
  await answer(disk)
  await change.click()
  const question = run.window.getByRole('dialog', { name: 'Use this data folder?' })
  await expect(question).toContainText(path)
  await shot('data-folder')
  expect(existsSync(path)).toBe(false)

  const again = join(dir, 'relaunch')
  // On Linux, a shell starts the program again. Here, a script takes its place.
  const program = join(dir, 'program')
  await writeFile(program, `#!/bin/sh\ngrep NoNewPrivs /proc/self/status > '${again}'\n`, { mode: 0o755 })
  await app.evaluate(({ app }, { again, program }) => {
    if (process.platform === 'linux') process.execPath = program
    else app.relaunch = () => process.getBuiltinModule('node:fs').writeFileSync(again, 'NoNewPrivs: 0')
  }, { again, program })
  await untilClosed(run, () => question.getByRole('button', { name: 'Use this folder' }).click())
  // With 1, `pkexec` cannot install the helper.
  await expect.poll(() => readFile(again, 'utf8').catch(() => '')).toMatch(/NoNewPrivs:\s0/)
  expect(await rest(old)).toEqual([])

  await run.restart()
  await expect(run.window.getByRole('heading', { name: 'Set up Webstack' })).toBeVisible()
  await expect(run.window.getByText(`in ${path}.`)).toBeVisible()
  // The settings came with it.
  expect(JSON.parse(await readFile(join(path, 'settings.json'), 'utf8'))).toMatchObject({ network: { hosts_file: false } })
  // The commands for terminals are in the new folder.
  await expect.poll(async () => (await readdir(join(path, 'shims')).catch(() => [])).length, { timeout: 20_000 }).toBeGreaterThan(1)

  await run.window.getByRole('button', { name: 'Not now' }).click()
  await expect(run.window.getByText('No projects yet.')).toBeVisible()
  const refused = await run.window.evaluate(
    (folder) => (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('data-folder:use', folder),
    join(dir, 'other'),
  )
  expect(refused).toMatchObject({ ok: false, error: { code: 'IN_USE' } })
})

test('with WEBSTACK_DATA, there is no choice', async () => {
  run = await launch({}, { setup: true })
  await expect(run.window.getByText(`in ${join(run.dir, 'data')}.`)).toBeVisible()
  await expect(run.window.getByRole('button', { name: 'Select a different folder' })).toHaveCount(0)
})
