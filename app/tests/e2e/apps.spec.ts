// The applications of the user that Webstack opens (CLI-30, CLI-31, GIT-8).
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { choose, launch, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
})
test.afterEach(() => run.close())

test('a project opens in the editor, the Git client and the terminal of the user', async () => {
  const { window, dir } = run
  // Writes its arguments to a file.
  const editor = join(dir, 'my editor.cjs')
  await writeFile(editor, `require('node:fs').writeFileSync(process.argv[2], process.argv.slice(3).join('|'))`)
  const command = (out: string): string => `"${process.execPath}" "${editor}" "${join(dir, out)}"`
  const root = join(dir, 'docs')
  await mkdir(root)
  await window.evaluate(
    (r) => (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', { name: 'Docs', root: r, mode: 'static' }),
    root,
  )

  await window.getByRole('link', { name: 'Settings', exact: true }).click()
  await window.getByRole('link', { name: 'Other apps' }).click()
  await choose(window.getByRole('combobox', { name: 'Editor', exact: true }), 'Your own command')
  await window.getByLabel('Editor command').fill(`${command('editor.txt')} {path} {line}`)
  await window.getByLabel('Editor command').press('Enter')
  await choose(window.getByRole('combobox', { name: 'Git client', exact: true }), 'Your own command')
  await window.getByLabel('Git client command').fill(command('git.txt'))
  await window.getByLabel('Git client command').press('Enter')
  await choose(window.getByRole('combobox', { name: 'Terminal', exact: true }), 'Your own command')
  await window.getByLabel('Terminal command').fill(`${command('terminal.txt')} {folder} {command}`)
  await window.getByLabel('Terminal command').press('Enter')
  await expect(window.getByText('Saved', { exact: true })).toBeVisible()
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'other-apps.png') })

  await window.reload()
  await window.getByRole('link', { name: 'Docs' }).first().click()
  const text = (name: string) => expect.poll(() => readFile(join(dir, name), 'utf8').catch(() => null), { timeout: 15_000 })
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Open in editor' }).click()
  await text('editor.txt').toBe(`${root}|1`)
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Open in Git client' }).click()
  await text('git.txt').toBe(root)
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Open terminal' }).click()
  // The shell with the environment of the project.
  await text('terminal.txt').toContain(`${root}|`)
  const files = join(dir, 'data', 'run', 'projects', 'docs', 'terminal')
  expect(await readFile(join(files, process.platform === 'win32' ? 'environment.json' : 'env.sh'), 'utf8')).toMatch(/WEBSTACK_PROJECT_ID\W+docs/)
  await expect(window.getByRole('alert')).toHaveCount(0)
})
