// Processes, tasks, Node, variables and proxy mode in the window (PROC-1 to PROC-16, PRJ-24).
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { choose, launch, openSection, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
  const root = join(run.dir, 'docs')
  await mkdir(root)
  await writeFile(join(root, 'hello.cjs'), `console.log('\\u001b[32mhello ' + process.env.GREETING + '\\u001b[39m'); process.exitCode = Number(process.argv[2])`)
  await run.window.evaluate(
    (path) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', { name: 'Docs', root: path, mode: 'static' }),
    root,
  )
  await run.window.reload()
  await run.window.getByRole('link', { name: 'Docs' }).last().click()
})
test.afterEach(() => run.close())

const saved = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(run.dir, 'data', 'projects', 'docs.json'), 'utf8')) as Record<string, unknown>

test('a task: add, run, failure, edit, delete', async () => {
  const { window } = run
  await openSection(window, 'Variables')
  await window.getByLabel('Name').fill('1GREETING')
  await window.getByLabel('Value').fill('world')
  await window.getByLabel('Value').press('Enter')
  await expect(window.getByRole('alert')).toContainText('does not start with a digit')
  await window.getByLabel('Name').fill('GREETING')
  await window.getByRole('checkbox', { name: 'Secret' }).click()
  await expect(window.getByText('Programs can still print it.')).toBeVisible()
  await window.getByLabel('Name').press('Enter')
  await expect(window.getByRole('img', { name: 'Hidden value' })).toBeVisible()
  await expect(window.getByText('WEBSTACK_PROJECT_ID')).toBeVisible()
  expect(await saved()).toMatchObject({ env: [{ name: 'GREETING', value: 'world', secret: true }] })

  await window.getByRole('tab', { name: 'Processes' }).click()
  await window.getByRole('button', { name: 'Add a task' }).click()
  const dialog = window.getByRole('dialog', { name: 'Add task' })
  await dialog.getByLabel('Name').first().fill('Say hello')
  await dialog.getByLabel('Command', { exact: true }).fill(`"${process.execPath}" hello.cjs 0`)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(window.getByText('Not run yet')).toBeVisible()

  await window.getByRole('button', { name: 'Start Say hello' }).click()
  const output = window.getByRole('log', { name: 'Output of Say hello' })
  await expect(output.getByText('hello world')).toHaveCSS('color', 'rgb(74, 222, 128)')
  await expect(window.getByText(/^Finished/)).toBeVisible()

  await window.getByRole('button', { name: 'Edit', exact: true }).click()
  const edit = window.getByRole('dialog', { name: 'Edit task' })
  await edit.getByLabel('Command', { exact: true }).fill(`"${process.execPath}" hello.cjs 3`)
  // The variable of the command wins, and "Save" takes an entry that was not added.
  await edit.getByRole('button', { name: 'More: variables' }).click()
  await edit.getByLabel('Name').last().fill('GREETING')
  await edit.getByLabel('Value').fill('again')
  await edit.getByRole('button', { name: 'Save' }).click()
  await window.getByRole('button', { name: 'Start Say hello' }).click()
  await expect(window.getByText(/^Failed .*, exit code 3$/)).toBeVisible()
  // The output is that of the last run only.
  await expect(output).toHaveText('hello again')

  await window.getByRole('button', { name: 'Edit', exact: true }).click()
  await window.getByRole('button', { name: 'Delete' }).click()
  const question = window.getByRole('dialog', { name: 'Delete "Say hello"?' })
  await question.getByRole('button', { name: 'Cancel' }).click()
  await expect(question).toHaveCount(0)
  await window.getByRole('button', { name: 'Delete' }).click()
  await question.getByRole('button', { name: 'Delete' }).click()
  await expect(window.getByText('No process and no task yet.')).toBeVisible()
  expect(await saved()).toMatchObject({ commands: [] })
})

test('a command does not start if its program is not installed', async () => {
  const { window } = run
  await window.evaluate(
    (patch) => (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke('projects:update', 'docs', patch),
    { node: { line: '24', pm: 'npm', pm_line: null }, commands: [{ id: 'build', name: 'Build', kind: 'task', cmd: 'npm run build' }] },
  )
  await window.getByRole('tab', { name: 'Processes' }).click()
  await window.getByRole('button', { name: 'Start Build' }).click()
  await expect(window.getByText('The task "Build" failed. Node 24 was not installed, so the command did not start.')).toBeVisible()
  await expect(window.getByRole('button', { name: 'Run again' })).toBeVisible()
})

test('the window shows a port that the app changes', async () => {
  const { window } = run
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
    window.evaluate(([c, a]) => (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke(c, ...a), [channel, args] as const)
  const command = { id: 'api', name: 'Api', kind: 'process', cmd: `"${process.execPath}" hello.cjs 0`, serves_http: { fixed: false, hostname: null } }
  // Tests that run at the same time use the default ports.
  await invoke('settings:update', { network: { port_min: 23_500, port_max: 23_599 } })
  await invoke('projects:update', 'docs', { commands: [command] })
  const port = async (): Promise<number> => ((await saved()) as { commands: { serves_http: { port: number } }[] }).commands[0]!.serves_http.port
  const first = await port()
  await openSection(window, 'Variables')
  await expect(window.getByText(String(first))).toBeVisible()
  const other = createServer()
  await new Promise<void>((resolve) => other.listen(first, '127.0.0.1', resolve))
  try {
    await invoke('commands:start', 'docs', 'api')
    expect(await port()).not.toBe(first)
    await expect(window.getByText(String(await port()))).toBeVisible()
  } finally {
    other.close()
  }
})

test('a process serves the site, a second one gets its own address', async () => {
  const { window } = run
  await openSection(window, 'Web server')
  await choose(window.getByLabel('The site comes from'), 'A process')
  const dialog = window.getByRole('dialog', { name: 'Add process' })
  await dialog.getByLabel('Name').first().fill('Web')
  await dialog.getByLabel('Command', { exact: true }).fill('pnpm run dev')
  await expect(dialog.getByRole('switch', { name: 'It answers web requests' })).toBeChecked()
  await expect(dialog.getByLabel('Its own address')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(window.getByLabel('Process', { exact: true })).toContainText('Web (pnpm run dev)')
  await expect(window.getByLabel('Public folder')).toHaveCount(0)
  expect(await saved()).toMatchObject({ mode: 'proxy', proxy_command: 'web', commands: [{ id: 'web', serves_http: { fixed: false, hostname: null } }] })

  await window.getByRole('tab', { name: 'Processes' }).click()
  await window.getByRole('button', { name: 'Add a process' }).click()
  await dialog.getByLabel('Name').first().fill('Api')
  await dialog.getByLabel('Command', { exact: true }).fill('node api.js {port}')
  await dialog.getByRole('switch', { name: 'It answers web requests' }).click()
  await expect(dialog.getByLabel('Its own address')).toHaveValue('api.docs.test')
  await dialog.getByRole('button', { name: /^More/ }).click()
  await dialog.getByLabel('Fixed port').fill('99999')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await dialog.getByLabel('Fixed port').fill('4555')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)

  await openSection(window, 'Web server')
  await window.getByLabel('Path', { exact: true }).fill('/api')
  await choose(window.getByLabel('Target'), 'Api')
  await window.getByRole('button', { name: 'Add' }).first().click()
  await expect(window.getByText('/api → Api')).toBeVisible()
  expect(await saved()).toMatchObject({ web: { proxy_routes: [{ path: '/api', command: 'api' }] }, commands: [{}, { serves_http: { port: 4555, fixed: true, hostname: 'api.docs.test' } }] })
})

test('the folder says what the project needs (PRJ-24)', async () => {
  const { window } = run
  await openSection(window, 'Node')
  await expect(window.getByText('This project does not use Node.')).toBeVisible()
  await writeFile(join(run.dir, 'docs', 'package.json'), JSON.stringify({ devDependencies: { vite: '8' }, scripts: { dev: 'vite' } }))
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Detect again' }).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog.getByText('Plain files → A process')).toBeVisible()
  await expect(dialog.getByText('npm run dev -- --port {port} --strictPort')).toBeVisible()
  await dialog.getByRole('button', { name: 'Use the selected values' }).click()
  await expect(dialog).toHaveCount(0)
  expect(await saved()).toMatchObject({ mode: 'proxy', proxy_command: 'vite', commands: [{ id: 'vite' }] })
})
