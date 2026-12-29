// Projects from Git, and their Git state (functional spec 13).
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { choose, launch, type Running } from './launch'

const git = (cwd: string, ...args: string[]): void =>
  void execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' })
async function commit(root: string, name: string, text = ''): Promise<void> {
  await writeFile(join(root, name), text)
  git(root, 'add', '.')
  git(root, 'commit', '-m', name)
}

let run: Running
test.beforeEach(async () => {
  // The other tests have a proxy that does not work.
  run = await launch({ NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' })
})
test.afterEach(() => run.close())

test('a project comes from Git, and shows its state', async () => {
  const { window, dir } = run
  const origin = join(dir, 'shop.git')
  await mkdir(origin)
  git(origin, 'init')
  await commit(origin, 'package.json', '{ "scripts": { "dev": "vite" }, "devDependencies": { "vite": "^8" } }')

  await window.getByRole('button', { name: 'Get from Git' }).click()
  const dialog = window.getByRole('dialog', { name: 'New project' })
  const get = dialog.getByRole('button', { name: 'Get the repository' })
  await expect(get).toBeDisabled()
  await dialog.getByLabel('Address of the repository').fill(join(dir, 'gone'))
  await dialog.getByLabel('Folder', { exact: true }).fill(join(dir, 'sites', 'shop'))
  await get.click()
  await expect(dialog.getByRole('log')).toContainText(/does not (exist|appear to be a git repository)/)
  await expect(dialog.getByRole('status').first()).toContainText('git clone')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'git-clone.png') })

  await dialog.getByLabel('Address of the repository').fill(origin)
  await get.click()
  await expect(dialog.getByText('Webstack found these settings')).toBeVisible({ timeout: 30_000 })
  await expect(dialog.getByRole('radio', { name: 'Existing folder' })).toBeChecked()
  await dialog.getByRole('button', { name: 'Create project' }).click()

  const card = window.locator('section', { has: window.getByRole('heading', { name: 'Git' }) })
  await expect(card).toContainText('Same as origin/main')
  await commit(origin, 'b')
  await card.getByRole('button', { name: 'Fetch' }).click()
  await expect(card).toContainText('1 commit to pull')
  await expect(card.getByRole('status')).toContainText('git fetch is done')
  await card.getByRole('button', { name: 'Pull' }).click()
  await expect(card).toContainText('Same as origin/main')
  await expect(card.getByRole('log')).toContainText('Fast-forward')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'git-card.png') })
  // The app sees a commit of a different program.
  await commit(join(dir, 'sites', 'shop'), 'c')
  // On Windows the app looks when its window gets the focus. A test computer has no focus.
  if (process.platform === 'win32') await run.app.evaluate(({ app }) => app.emit('browser-window-focus'))
  await expect(card).toContainText('1 commit to push')
  await window.getByRole('link', { name: 'All projects' }).click()
  const row = window.getByRole('row', { name: /shop/ })
  await expect(row).toContainText('main')
  await expect(row.getByRole('img', { name: '1 commit to push' })).toBeVisible()
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'git-home.png') })
})

test('a command that needs an answer goes to the terminal', async () => {
  const { window, dir } = run
  const server = createServer((_request, response) => void response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    // Writes its arguments to a file.
    const terminal = join(dir, 'terminal.cjs')
    await writeFile(terminal, `require('node:fs').writeFileSync(process.argv[2], process.argv.slice(3).join('|'))`)
    await window.getByRole('link', { name: 'Settings', exact: true }).click()
    await window.getByRole('link', { name: 'Other apps' }).click()
    await choose(window.getByRole('combobox', { name: 'Terminal', exact: true }), 'Your own command')
    await window.getByLabel('Terminal command').fill(`"${process.execPath}" "${terminal}" "${join(dir, 'out.txt')}" {command}`)
    await window.getByLabel('Terminal command').press('Enter')

    await window.getByRole('link', { name: 'All projects' }).click()
    await window.getByRole('button', { name: 'Get from Git' }).click()
    const dialog = window.getByRole('dialog', { name: 'New project' })
    await dialog.getByLabel('Address of the repository').fill(`http://127.0.0.1:${(server.address() as AddressInfo).port}/shop.git`)
    await dialog.getByLabel('Folder', { exact: true }).fill(join(dir, 'sites', 'shop'))
    await dialog.getByRole('button', { name: 'Get the repository' }).click()
    await expect(dialog.getByText('Git needs an answer from you')).toBeVisible({ timeout: 30_000 })
    await dialog.getByRole('button', { name: 'Run in terminal' }).click()
    await expect(dialog.getByRole('button', { name: 'Use the folder' })).toBeVisible()
    if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'git-answer.png') })
    await expect.poll(() => readFile(join(dir, 'out.txt'), 'utf8').catch(() => ''), { timeout: 15_000 }).toMatch(process.platform === 'win32' ? /git' 'clone'/ : /run\.command$/)
    // The app finds no settings in a folder that is not complete.
    await dialog.getByRole('button', { name: 'Use the folder' }).click()
    await expect(dialog.getByRole('alert')).toContainText('The clone is not complete.')
    const root = join(dir, 'sites', 'shop')
    await mkdir(root, { recursive: true })
    git(root, 'init')
    await dialog.getByRole('button', { name: 'Use the folder' }).click()
    await expect(dialog.getByRole('alert')).toContainText('The clone is not complete.')
    await commit(root, 'index.php', '<?php')
    await dialog.getByRole('button', { name: 'Use the folder' }).click()
    await expect(dialog.getByRole('radio', { name: 'Existing folder' })).toBeChecked()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  } finally {
    server.close()
  }
})
