// The checks of the System screen and the diagnostics file (LOG-6, LOG-7).
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launch, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
})
test.afterEach(() => run.close())

const shot = async (name: string): Promise<void> => {
  if (process.env.SCREENSHOT_DIR) await run.window.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}.png`) })
}

test('the diagnostics have no personal data, and the user sees them first', async () => {
  const { app, window, dir } = run
  const root = join(dir, 'client-shop')
  await mkdir(root)
  const variables = { plain: 'plain-value-of-shop', secret: 'secret-value-of-shop' }
  await window.evaluate(
    async ([root, plain, secret]) => {
      const { invoke } = (globalThis as unknown as { webstack: { invoke(c: string, ...args: unknown[]): Promise<{ value: { id: string } }> } }).webstack
      const { value } = await invoke('projects:create', { name: 'Shop', root, mode: 'static' })
      await invoke('projects:update', value.id, { env: [{ name: 'A', value: plain }, { name: 'B', value: secret, secret: true }] })
      await invoke('settings:update', { general: { database_client: 'client --password=hidden-word' }, defaults: { projects_folder: root } })
    },
    [root, variables.plain, variables.secret] as const,
  )
  const log = join(dir, 'data', 'logs', 'app', 'app.log')
  const line = `cannot open ${join(homedir(), 'x')} and ${join(root, 'y')} for ${userInfo().username} on ${hostname()}: ${variables.plain} ${variables.secret}`
  await writeFile(log, `${line}\n`, { flag: 'a' })

  await window.getByRole('link', { name: /^System/ }).click()
  await window.getByRole('button', { name: 'Export diagnostics' }).click()
  const dialog = window.getByRole('dialog', { name: 'Export diagnostics' })
  const content = dialog.locator('pre')
  await expect(content).toContainText('"webstack":', { timeout: 20_000 })
  await shot('diagnostics')
  let all = ''
  for (const name of ['versions.json', 'checks.json', 'settings.json', 'app.log']) {
    await dialog.getByRole('tab', { name }).click()
    await expect(dialog.getByLabel(name, { exact: true }).last()).toBeVisible()
    all += (await content.textContent()) ?? ''
  }
  expect(all).toContain('cannot open ~')
  expect(all).toContain('for <user> on <computer>: <value> <value>')
  expect(all).toContain('"database_client": "<set>"')
  expect(all).toMatch(/"git": (null|\{)/)
  for (const text of [homedir(), 'client-shop', variables.plain, variables.secret, 'hidden-word']) expect(all.toLowerCase()).not.toContain(text.toLowerCase())
  // The last file is the log. The name of the user can be a part of a different word.
  const words = ((await content.textContent()) ?? '').toLowerCase().split(/[^\p{L}\p{N}-]+/u)
  for (const name of [userInfo().username, hostname()]) expect(words).not.toContain(name.toLowerCase())

  const file = join(dir, 'report.zip')
  await app.evaluate(({ dialog }, path) => {
    const answers = [{ canceled: true, filePath: '' }, { canceled: false, filePath: path }]
    dialog.showSaveDialog = (() => Promise.resolve(answers.shift())) as unknown as typeof dialog.showSaveDialog
  }, file)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByText(`Saved: ${file}`)).toBeVisible()
  expect((await readFile(file)).subarray(0, 4).toString('latin1')).toBe('PK\x03\x04')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
})

test('a server of an earlier run shows, and the app can stop it (LOG-6)', async () => {
  const build = join(run.dir, 'data', 'builds', 'nginx', '1.30.0-1')
  const name = process.platform === 'win32' ? 'nginx.exe' : 'nginx'
  await mkdir(build, { recursive: true })
  await copyFile(process.execPath, join(build, name))
  await writeFile(
    join(build, 'build.json'),
    JSON.stringify({ package: 'nginx', name: 'nginx', kind: 'server', line: '1.30', version: '1.30.0', revision: 1, size: 1, layout: { server: name }, extensions: [] }),
  )
  await run.restart()
  const server = spawn(join(build, name), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    const { window } = run
    await window.getByRole('link', { name: /^System/ }).click()
    const problem = window.getByText(`They can block ports and databases: ${name} (process ${server.pid}).`)
    await expect(problem).toBeVisible()
    await shot('system-checks')
    const ended = new Promise((resolve) => server.once('exit', resolve))
    await window.getByRole('button', { name: 'Stop them' }).click()
    await ended
    await expect(problem).toHaveCount(0)
    await expect(window.getByRole('listitem').filter({ hasText: 'Leftover servers' })).toContainText('None')
  } finally {
    server.kill()
  }
})
