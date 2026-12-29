// The Services tab of a project and the Services screen, with a signed test
// catalog (SVC-10 to SVC-24, PRJ-52). The programs cannot run:
// live-catalog.spec.ts tests real ones.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { InstanceView, ServicesView } from '@shared/service'
import { DEBUG_COMPANION, HAS_TEST_CATALOG, TestCatalog, testLines, type TestLine } from '../helpers/catalog'
import { choose, launch, type Running } from './launch'

test.skip(process.env.WEBSTACK_EXE !== undefined, 'needs the debug companion')

const service = (id: string, name: string, line: string): TestLine => ({
  package: id, name, kind: 'service', line,
  builds: [{ version: `${line}.1`, files: { 'bin/server': name }, layout: { server: 'bin/server', client: 'bin/client', dump: 'bin/dump', stop: { method: 'signal' } } }],
})
const redis = process.platform === 'win32' ? service('redis', 'Redis', '8') : service('valkey', 'Valkey', '9')

let run: Running
let catalog: TestCatalog
let dir: string
const saved = async (...path: string[]): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(run.dir, 'data', ...path), 'utf8')) as Record<string, unknown>
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  run.window.evaluate(([c, a]) => (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke(c, ...a), [channel, args] as const)

test.beforeEach(async () => {
  expect(HAS_TEST_CATALOG, 'run cargo test first').toBe(true)
  dir = await mkdtemp(join(tmpdir(), 'webstack-catalog-'))
  catalog = await TestCatalog.start(dir)
  const none = { package: 'postgresql', name: 'PostgreSQL', kind: 'service', line: '19', status: 'unavailable', reason: 'No build.', builds: [] }
  await catalog.publish([...testLines(), service('mysql', 'MySQL', '9.7'), service('mysql', 'MySQL', '8.4'), none, redis, service('mailpit', 'Mailpit', '1')])
  run = await launch({ ...catalog.env, WEBSTACK_COMPANION: DEBUG_COMPANION })
  for (const name of ['Shop', 'Blog']) {
    await mkdir(join(run.dir, name))
    await invoke('projects:create', { name, root: join(run.dir, name), mode: 'php', php_line: name === 'Shop' ? '7.4' : '8.3' })
  }
  // An old PHP version cannot log in to MySQL 9.7.
  await invoke('projects:update', 'shop', { php: { line: '7.0', workers: 1 } })
  await run.window.reload()
  await run.window.getByRole('link', { name: 'Shop' }).last().click()
  await run.window.getByRole('tab', { name: 'Services' }).click()
})
test.afterEach(async () => {
  await run.close()
  await catalog.stop()
  await rm(dir, { recursive: true, force: true })
})

test('a project gets a database, and the database stays when the project leaves', async () => {
  const { window } = run
  await window.getByRole('button', { name: 'Add service' }).click()
  const dialog = window.getByRole('dialog', { name: 'Add service' })
  await expect(dialog.getByLabel('Version')).toHaveText('8.4')
  await choose(dialog.getByLabel('Version'), '9.7')
  await expect(dialog.getByRole('status')).toContainText('PHP 7.0 cannot log in to MySQL 9.7. Use MySQL 8.4')
  await expect(dialog.getByRole('button', { name: 'Add' })).toBeDisabled()
  await choose(dialog.getByLabel('Version'), '8.4')
  await expect(dialog.getByLabel('Name of the database')).toHaveValue('shop')
  await expect(dialog).toContainText('Webstack also downloads MySQL 8.4')
  await dialog.getByRole('combobox', { name: 'Service' }).click()
  await expect(window.getByRole('option', { name: 'PostgreSQL (not on this system)' })).toBeDisabled()
  await window.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'Add' }).click()

  const card = window.getByRole('region', { name: 'MySQL 8.4' })
  await expect(card).toContainText('Stopped')
  const { services: [{ account }] } = (await saved('projects', 'shop.json')) as { services: [{ account: { password: string } }] }
  await expect(card).not.toContainText(account.password)
  await card.getByRole('button', { name: 'Show the password' }).click()
  await expect(card).toContainText(account.password)
  await card.getByRole('button', { name: 'Copy .env lines' }).click()
  await expect(card.getByRole('button', { name: 'Copied' })).toBeVisible()
  const { port } = (await saved('instances', 'mysql-8.4-shared.json')) as { port: number }
  // The clipboard of Windows has CRLF.
  expect((await run.app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n')).toBe(
    `DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=${port}\nDB_DATABASE=shop\nDB_USERNAME=shop\nDB_PASSWORD=${account.password}\n`,
  )
  await card.getByRole('button', { name: 'More actions', exact: true }).click()
  await window.getByRole('menuitem', { name: 'Copy lines for wp-config.php' }).click()
  await expect.poll(() => run.app.evaluate(({ clipboard }) => clipboard.readText())).toContain(`define( 'DB_HOST', '127.0.0.1:${port}' );`)
  // The build arrived.
  await expect(window.getByRole('status').filter({ hasText: 'Not installed' })).not.toContainText('MySQL')

  // An import can delete tables, so the app asks before it opens the dialog of the system.
  await run.app.evaluate(({ dialog }) => {
    const g = globalThis as { files?: number }
    g.files = 0
    dialog.showOpenDialog = () => (g.files!++, Promise.resolve({ canceled: true, filePaths: [] }))
  })
  const files = (): Promise<number> => run.app.evaluate(() => (globalThis as { files?: number }).files!)
  const ask = window.getByRole('dialog', { name: 'Import a file into "shop"?' })
  const importFile = card.getByRole('button', { name: 'Import a file into shop' })
  await importFile.click()
  await expect(ask).toContainText('export it first')
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toBeHidden()
  await importFile.click()
  expect(await files()).toBe(0)
  await ask.getByRole('button', { name: 'Select a file' }).click()
  await expect.poll(files).toBe(1)
  await expect(ask).toBeHidden()

  await card.getByRole('button', { name: 'More actions for MySQL 8.4' }).click()
  await window.getByRole('menuitem', { name: 'Remove from project' }).click()
  const leave = window.getByRole('dialog', { name: 'Remove MySQL 8.4 from "Shop"?' })
  await expect(leave.getByRole('group', { name: 'Database "shop" (MySQL 8.4)' }).getByRole('radio', { name: 'Keep' })).toBeChecked()
  await leave.getByRole('button', { name: 'Remove' }).click()
  await expect(window.getByText('This project uses no services.')).toBeVisible()
  expect(await saved('instances', 'mysql-8.4-shared.json')).toMatchObject({ kept: [{ databases: ['shop'] }] })

  // The project can have it back.
  await window.getByRole('button', { name: 'Add service' }).click()
  await expect(dialog).not.toContainText('Webstack has kept')
  await dialog.getByLabel('Name', { exact: true }).fill('shop')
  await expect(dialog).toContainText('Webstack has kept a database with this name. The project gets it with its data.')
  await choose(dialog.getByLabel('Database'), 'shop (not used by a project)')
  await dialog.getByRole('button', { name: 'Add' }).click()
  await expect(card).toBeVisible()
  expect(await saved('projects', 'shop.json')).toMatchObject({ services: [{ account }] })

  // An error is at the field.
  const name = card.getByRole('textbox', { name: 'Name of the database' })
  await name.fill('shop')
  await name.press('Enter')
  await expect(card).toContainText('MySQL 8.4 has a database "shop" already.')
  await name.fill('kept')
  await expect(card).not.toContainText('already.')
  expect(await invoke('services:attach', 'blog', { service: 'mysql', line: '8.4', dedicated: false, database: 'kept' })).toMatchObject({ ok: true })
  expect(await invoke('services:detach', 'blog', 'mysql-8.4-shared', [])).toMatchObject({ ok: true })
  await expect(card).toContainText('Use a different name, or delete the kept database on the Services screen.')
})

test('a project gets the service of a removed project', async () => {
  const { window } = run
  expect(await invoke('services:attach', 'blog', { service: 'mysql', line: '8.4', dedicated: true })).toMatchObject({ ok: true })
  const { services } = (await saved('projects', 'blog.json')) as { services: unknown }
  expect(await invoke('projects:remove', 'blog', {})).toMatchObject({ ok: true })
  await window.getByRole('button', { name: 'Add service' }).click()
  const dialog = window.getByRole('dialog', { name: 'Add service' })
  await choose(dialog.getByLabel('Version'), '8.4')
  await expect(dialog.getByRole('radio', { name: 'The shared service' })).toBeChecked()
  const left = dialog.getByRole('radio', { name: 'The service of the removed project "blog"' })
  await expect(dialog).toContainText('It becomes the service of this project, with its data: blog.')
  await left.click()
  await expect(dialog.getByLabel('Database')).toHaveText('blog (not used by a project)')
  await dialog.getByRole('button', { name: 'Add' }).click()
  const card = window.getByRole('region', { name: 'MySQL 8.4' })
  await expect(card).toContainText('Only for this project')
  expect(await saved('projects', 'shop.json')).toMatchObject({ services })
  expect(await saved('instances', 'mysql-8.4-blog.json')).toMatchObject({ project: 'shop', kept: [] })
})

test('the versions are there after each start of the app (RT-7)', async () => {
  // The app reads one file of each project before it is complete.
  for (let i = 0; i < 40; i++) {
    await mkdir(join(run.dir, `P${i}`))
    await invoke('projects:create', { name: `P${i}`, root: join(run.dir, `P${i}`), mode: 'php', php_line: '8.3' })
  }
  await run.restart()
  await expect.poll(() => invoke('runtimes:list')).toMatchObject({ catalog: { checking: false, error: null, fetched_at: expect.stringMatching(/^20/) as unknown } })
})

test('the databases of a project move to a different version, or stay if that fails (SVC-33)', async () => {
  const { window } = run
  await invoke('projects:update', 'shop', { php: { line: '8.3', workers: 1 } })
  expect(await invoke('services:attach', 'shop', { service: 'mysql', line: '8.4', dedicated: false })).toMatchObject({ ok: true })
  const card = window.getByRole('region', { name: 'MySQL 8.4' })
  await card.getByRole('button', { name: 'More actions for MySQL 8.4' }).click()
  await window.getByRole('menuitem', { name: 'Move databases' }).click()
  const dialog = window.getByRole('dialog', { name: 'Move the databases out of MySQL 8.4' })
  await expect(dialog).toContainText('Webstack copies shop to the service that you select here.')
  await expect(dialog.getByLabel('Version')).toHaveText('9.7')
  await expect(dialog).toContainText('Webstack also downloads MySQL 9.7')
  await choose(dialog.getByLabel('Version'), '8.4')
  await expect(dialog.getByRole('radio', { name: 'The shared service' })).toBeDisabled()
  await expect(dialog.getByRole('radio', { name: 'A service only for this project' })).toBeChecked()
  await choose(dialog.getByLabel('Version'), '9.7')
  await expect(dialog.getByRole('radio', { name: 'The shared service' })).toBeChecked()
  await dialog.getByRole('button', { name: 'Move' }).click()
  // The programs of the test catalog do not start.
  await expect(card.getByRole('alert')).toBeVisible({ timeout: 30_000 })
  await expect(card.getByRole('button', { name: 'More actions for MySQL 8.4' })).toBeEnabled()
  expect(await saved('projects', 'shop.json')).toMatchObject({ services: [{ instance: 'mysql-8.4-shared' }] })
  await window.getByRole('link', { name: 'Services', exact: true }).click()
  await expect(window.getByRole('navigation', { name: 'Services' }).getByRole('listitem')).toHaveText([/MySQL 8.4/])
  // The message was for the project, and the user saw it.
  await expect(window.getByRole('alert')).toHaveCount(0)
  await window.getByRole('list', { name: 'Projects' }).getByRole('link', { name: 'Shop' }).click()
  await window.getByRole('tab', { name: 'Services' }).click()
  await expect(card).toBeVisible()
  await expect(card.getByRole('alert')).toHaveCount(0)
})

test('all services, and what the app asks before it deletes them', async () => {
  const { window } = run
  for (const [project, input] of [
    ['shop', { service: 'redis', line: redis.line, dedicated: true }], ['shop', { service: 'mailpit', line: '1', dedicated: false }], ['blog', { service: 'mailpit', line: '1', dedicated: false }],
  ] as const) expect(await invoke('services:attach', project, input)).toMatchObject({ ok: true })
  await expect(window.getByRole('region', { name: 'Redis-compatible' })).toContainText('Only for this project')
  await expect(window.getByRole('region', { name: 'Mailpit' })).toContainText('Also used by Blog')

  await window.getByRole('link', { name: 'Services', exact: true }).click()
  const list = window.getByRole('navigation', { name: 'Services' })
  await expect(list.getByRole('listitem')).toHaveText([/Mailpit.*Blog, Shop/, /Redis-compatible.*Shop/])
  await window.getByRole('button', { name: 'Add service' }).click()
  const dialog = window.getByRole('dialog', { name: 'Add service' })
  await expect(dialog.getByRole('radio')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Add' }).click()
  await expect(list.getByRole('link', { name: 'MySQL 9.7' })).toHaveAttribute('aria-current', 'page')
  await expect(window.getByText('The user root has all rights on this service.')).toBeVisible()
  const port = window.getByLabel('Port')
  await port.fill('99999')
  await port.press('Enter')
  await expect(window.getByRole('alert')).toBeVisible()
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Delete' }).click()
  const question = window.getByRole('dialog', { name: 'Delete MySQL 9.7?' })
  await expect(question.getByRole('button', { name: 'Delete' })).toBeDisabled()
  await question.getByLabel('Type "MySQL 9.7" to delete it').fill('mysql 9.7')
  await question.getByRole('button', { name: 'Delete' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(2)

  await list.getByRole('link', { name: 'Redis-compatible' }).click()
  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(window.getByRole('dialog')).toContainText('These projects use it: Shop.')
  await window.getByRole('button', { name: 'Close' }).click()

  // The service of one project goes away with the project, if the user wants that.
  await window.getByRole('list', { name: 'Projects' }).getByRole('link', { name: 'Shop' }).click()
  await window.getByRole('button', { name: 'More actions', exact: true }).first().click()
  await window.getByRole('menuitem', { name: 'Remove from Webstack' }).click()
  const remove = window.getByRole('dialog', { name: 'Remove "Shop" from Webstack?' })
  await expect(remove).toContainText('Redis-compatible, only for this project')
  await remove.getByText('Delete', { exact: true }).click()
  await remove.getByRole('button', { name: 'Remove' }).click()
  await window.getByRole('link', { name: 'Services', exact: true }).click()
  await expect(list.getByRole('listitem')).toHaveText([/Mailpit.*Blog/])
})

test('the settings of a service open in the config editor (SVC-15)', async () => {
  const { window } = run
  expect(await invoke('services:add', 'redis', redis.line)).toMatchObject({ ok: true })
  await window.getByRole('link', { name: 'Services', exact: true }).click()
  await window.getByRole('button', { name: 'More actions' }).click()
  const [editor] = await Promise.all([run.app.waitForEvent('window'), window.getByRole('menuitem', { name: 'Edit config' }).click()])
  const code = editor.getByRole('textbox', { name: 'Additional settings' })
  await expect(code).toContainText('# maxmemory 256mb')
  await expect(editor).toHaveTitle('Redis-compatible - Additional settings')
  await expect(editor.getByRole('button', { name: 'Revert to last valid' })).toHaveCount(0)
  await code.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
  await editor.keyboard.type('maxmemory 64mb')
  await editor.keyboard.press('ControlOrMeta+s')
  await expect(editor.getByTestId('unsaved')).toBeHidden()
  expect(await readFile(join(run.dir, 'data', 'config', 'instances', 'redis-shared', 'user.conf'), 'utf8')).toMatch(/\nmaxmemory 64mb$/)

  // The programs of the test catalog do not start, so the test sends the state.
  const { instances: [instance] } = (await invoke('services:list')) as ServicesView
  const send = (change: Partial<InstanceView>): Promise<void> =>
    run.app.evaluate(({ BrowserWindow }, v) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('services:change', v)), { instances: [{ ...instance!, ...change }], problems: [] })
  const notice = editor.getByTestId('service')
  await expect(notice).toBeHidden()
  await send({ state: 'running', restart: true })
  await expect(notice).toContainText('The config file changed.')
  await expect(notice.getByRole('button', { name: 'Restart' })).toBeVisible()
  await send({ state: 'failed', detail: 'Stopped with exit code 1. Bad directive' })
  await expect(notice).toContainText('Bad directive')
  await expect(notice.getByRole('button', { name: 'Start again' })).toBeVisible()

  const closed = editor.waitForEvent('close')
  expect(await invoke('services:delete', 'redis-shared', 'Redis-compatible')).toMatchObject({ ok: true })
  await closed
})

test('a mail without Mailpit shows a message that offers Mailpit', async () => {
  const { window } = run
  // The companion makes this file when PHP starts it as the mail program.
  const block = (): Promise<void> => writeFile(join(run.dir, 'data', 'run', 'blocked-mail', 'shop'), '')
  const notice = window.getByRole('main').getByRole('status').filter({ hasText: 'PHP wanted to send mail' })
  await block()
  await expect(notice).toContainText('Webstack did not send it')
  await notice.getByRole('button', { name: 'Close' }).click()
  await expect(notice).toBeHidden()

  await block()
  await notice.getByRole('button', { name: 'Add Mailpit' }).click()
  const dialog = window.getByRole('dialog', { name: 'Add service' })
  await expect(dialog.getByRole('combobox', { name: 'Service' })).toHaveText('Mailpit')
  await dialog.getByRole('button', { name: 'Add' }).click()
  await expect(window.getByRole('region', { name: 'Mailpit' })).toBeVisible()
  await expect(notice).toBeHidden()
})
