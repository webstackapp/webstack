// The Runtimes screen and the Downloads panel with a signed test catalog.
// The packaged app does not accept a test catalog, so it skips this test.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { DEBUG_COMPANION, HAS_TEST_CATALOG, TestCatalog, testLines } from '../helpers/catalog'
import { launch, openSection, type Running } from './launch'

test.skip(process.env.WEBSTACK_EXE !== undefined, 'needs the debug companion')

let run: Running
let catalog: TestCatalog
let dir: string

test.beforeEach(async () => {
  expect(HAS_TEST_CATALOG, 'run cargo test first').toBe(true)
  dir = await mkdtemp(join(tmpdir(), 'webstack-catalog-'))
  catalog = await TestCatalog.start(dir)
  await catalog.publish(testLines())
  run = await launch({ ...catalog.env, WEBSTACK_COMPANION: DEBUG_COMPANION })
})
test.afterEach(async () => {
  await run.close()
  await catalog.stop()
  await rm(dir, { recursive: true, force: true })
})

test('install, update, uninstall and a failed download', async () => {
  const { window } = run
  await window.getByRole('link', { name: 'Runtimes' }).click()
  const row = (line: string) => window.getByRole('main').getByRole('listitem').filter({ hasText: `PHP ${line}` })
  await expect(row('8.3')).toContainText('Download')
  // Old versions show only when the user asks for them.
  await expect(row('7.4')).toHaveCount(0)
  await window.getByRole('button', { name: /old versions? without security updates/ }).click()
  await expect(row('7.4')).toContainText('No security updates')
  await expect(row('7.0')).toContainText('Not on this system')
  await expect(window.getByRole('button', { name: 'Downloads' })).toHaveCount(0)

  const place = await window.getByRole('heading', { name: 'Runtimes' }).boundingBox()
  catalog.hold = 'php-8.3'
  await window.getByRole('button', { name: 'Install PHP 8.3' }).click()
  await expect(row('8.3')).toContainText('0%')
  await window.getByRole('button', { name: 'Install PHP 7.4' }).click()
  await expect(row('7.4')).toContainText('Waiting')
  await expect(window.getByRole('button', { name: 'Downloads' })).toBeVisible()
  // The screen does not move under the pointer of the user.
  expect(await window.getByRole('heading', { name: 'Runtimes' }).boundingBox()).toEqual(place)
  await window.getByRole('button', { name: 'Downloads' }).click()
  const panel = window.getByRole('dialog', { name: 'Downloads' })
  await expect(panel.getByRole('listitem')).toHaveCount(2)
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'downloads.png') })
  catalog.hold = null
  await panel.getByRole('button', { name: 'Cancel' }).first().click()
  await expect(panel.getByRole('listitem')).toHaveText([/PHP 7\.4\.33.*Done, verified/])
  await panel.getByRole('button', { name: 'Clear finished' }).click()
  await expect(panel).toContainText('No downloads.')
  await window.keyboard.press('Escape')
  await expect(window.getByRole('button', { name: 'Downloads' })).toHaveCount(0)
  const more = (line: string) => window.getByRole('button', { name: `More actions for PHP ${line}` })
  await expect(more('7.4')).toBeVisible()
  await window.getByRole('button', { name: 'Install PHP 8.3' }).click()
  await expect(more('8.3')).toBeVisible()
  if (process.platform === 'win32') {
    // Only the user, the administrators and the system have access.
    const data = join(run.dir, 'data')
    for (const folder of [data, join(data, 'builds/php/8.3.1-1')]) {
      const { stdout } = await promisify(execFile)('icacls', [normalize(folder)])
      expect(stdout.match(/:\(/g), stdout).toHaveLength(3)
      expect(stdout).toContain('SYSTEM:')
    }
  }

  const root = join(run.dir, 'shop')
  await mkdir(root)
  await window.evaluate(
    (path) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', {
        name: 'Shop', root: path, mode: 'php', php_line: '8.3',
      }),
    root,
  )
  await expect(row('8.3')).toContainText('Shop')
  const uninstall = async (line: string): Promise<void> => {
    await more(line).click()
    await window.getByRole('menuitem', { name: 'Uninstall' }).click()
  }
  await uninstall('8.3')
  await expect(window.getByText('These projects use PHP 8.3: Shop.')).toBeVisible()
  await uninstall('7.4')
  await expect(window.getByRole('button', { name: 'Install PHP 7.4' })).toBeVisible()

  const lines = testLines('8.3.2')
  lines[0]!.builds[0]!.damaged = true
  await catalog.publish(lines)
  await window.getByRole('button', { name: 'Check now' }).click()
  await expect(row('8.3')).toContainText('Update to 8.3.2')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'runtimes.png') })
  await window.getByRole('button', { name: 'Update PHP 8.3' }).click()
  await window.getByRole('button', { name: 'Downloads: 1 failed' }).click()
  await expect(panel).toContainText('download check failed')
  await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('an expired catalog needs a confirmation', async () => {
  const { window } = run
  await catalog.publish(testLines(), { expires: '2026-12-02T00:00:00Z' })
  await window.getByRole('link', { name: 'Runtimes' }).click()
  await window.getByRole('button', { name: 'Check now' }).click()
  await expect(window.getByRole('main').getByRole('status')).toContainText('The list of builds is too old.')
  await window.getByRole('tab', { name: 'Web servers' }).click()
  await window.getByRole('button', { name: 'Install Caddy 2.11' }).click()
  await expect(window.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await window.getByRole('dialog').getByRole('button', { name: 'Install' }).click()
  await expect(window.getByRole('listitem').filter({ hasText: '2.11.9' })).toContainText('Used by Webstack')
  await window.getByRole('button', { name: 'Install nginx 1.30' }).click()
  await window.getByRole('dialog').getByRole('button', { name: 'Install' }).click()
  // No other build is available.
  await expect(window.getByRole('heading', { name: 'Available' })).toHaveCount(0)
  // Webstack itself needs Caddy, so it has no "Uninstall".
  await expect(window.getByRole('button', { name: 'More actions for Caddy 2.11' })).toHaveCount(0)
})

test('a project installs its missing builds and changes its extensions (PRJ-15, PHP-6)', async () => {
  const { window } = run
  const root = join(run.dir, 'shop')
  await mkdir(root)
  await window.evaluate(
    (path) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', {
        name: 'Shop', root: path, mode: 'php', php_line: '8.3',
      }),
    root,
  )
  await window.reload()
  await window.getByRole('link', { name: 'Shop' }).last().click()
  const main = window.getByRole('main')
  await expect(main.getByText('Not installed: PHP 8.3, nginx, Caddy.')).toBeVisible()
  await openSection(window, 'PHP')
  await expect(window.getByText('The list shows after PHP 8.3 is installed.')).toBeVisible()
  await main.getByRole('button', { name: 'Install' }).click()

  const intl = window.getByRole('checkbox', { name: 'intl' })
  await expect(intl).toBeChecked()
  await expect(main.getByText('Not installed:')).toHaveCount(0)
  await intl.click()
  await expect(intl).not.toBeChecked()
  await expect
    .poll(() => readFile(join(run.dir, 'data/projects/shop.json'), 'utf8').then(JSON.parse, () => null))
    .toMatchObject({ php: { extensions: { intl: false } } })
})

test('a new project downloads its builds, then runs its install tasks (PRJ-15, PRJ-16)', async () => {
  const { window, dir: folder } = run
  const root = join(folder, 'shop')
  await mkdir(root)
  const project = {
    name: 'Shop', root, mode: 'php', php_line: '8.3',
    commands: [{ id: 'install', name: 'install', kind: 'task', cmd: 'exit 3' }, { id: 'next', name: 'next', kind: 'task', cmd: 'exit 4' }],
  }
  // The app gets the catalog after its start.
  await expect.poll(() => window.evaluate(`webstack.invoke('runtimes:list').then((v) => v.packages.length)`)).toBeGreaterThan(0)
  await window.evaluate(`webstack.invoke('projects:create', ${JSON.stringify(project)}).then(() => void webstack.invoke('projects:prepare', 'shop', ['install', 'next']))`)
  await window.reload()
  await window.getByRole('link', { name: 'Shop' }).last().click()
  const main = window.getByRole('main')
  await expect(main.getByText('The task "install" failed. Stopped with exit code 3.')).toBeVisible()
  await expect(main.getByText('Not installed:')).toHaveCount(0)
  // The next task does not run after a failure.
  await expect(main.getByText('The task "next" failed.')).toHaveCount(0)
  await main.getByRole('link', { name: 'Show output' }).click()
  await expect(window.getByRole('tab', { name: 'Processes' })).toHaveAttribute('aria-selected', 'true')
  await expect(main.getByRole('heading', { name: 'Output of install' })).toBeVisible()
})

test('a new version of the app shows, and the user can close the notice (UPD-1)', async () => {
  const { window } = run
  const notice = window.getByRole('status').filter({ hasText: 'Webstack 9.1.0 is available.' })
  const about = async (): Promise<void> => {
    await window.getByRole('link', { name: 'Settings' }).click()
    await window.getByRole('link', { name: 'About' }).click()
  }
  await about()
  await window.getByRole('button', { name: 'Look for a new version' }).click()
  await expect(window.getByRole('main').getByText('There is no newer version.').first()).toBeAttached()

  await catalog.publish(testLines(), { app: { version: '9.1.0', page: 'https://example.test/app' } })
  await window.getByRole('button', { name: 'Look for a new version' }).click()
  await expect(notice.getByRole('link', { name: 'Download' })).toHaveAttribute('href', 'https://example.test/app')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'new-version.png') })
  await notice.getByRole('button', { name: 'Close' }).click()
  await expect(window.getByRole('button', { name: 'Close' })).toHaveCount(0)
  // "About" still shows it, also after a new start.
  await run.restart()
  await run.window.getByRole('link', { name: 'Settings' }).click()
  await run.window.getByRole('link', { name: 'About' }).click()
  await expect(run.window.getByRole('link', { name: 'Download' })).toHaveCount(1)
})

test('the licences of the installed builds and of the libraries (APP-36)', async () => {
  const { window } = run
  const lines = testLines('8.3.2')
  Object.assign(lines[0]!.builds[0]!, { licences: ['MIT', 'PHP-3.01'], notices: 'LICENSES' })
  await catalog.publish(lines)
  await window.getByRole('link', { name: 'Runtimes' }).click()
  await window.getByRole('button', { name: 'Check now' }).click()
  // Before the new list comes, "Install" gets the build of the first list.
  await expect(window.getByRole('main').getByRole('listitem').filter({ hasText: 'PHP 8.3' })).toContainText('8.3.2')
  await window.getByRole('button', { name: 'Install PHP 8.3' }).click()
  await expect(window.getByRole('button', { name: 'More actions for PHP 8.3' })).toBeVisible()
  expect(JSON.parse(await readFile(join(run.dir, 'data/builds/php/8.3.2-1/build.json'), 'utf8'))).toMatchObject({ licences: ['MIT', 'PHP-3.01'], notices: 'LICENSES' })

  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('link', { name: 'About' }).click()
  await window.getByRole('button', { name: 'Show the licences' }).click()
  const dialog = window.getByRole('dialog', { name: 'Licences' })
  await expect(dialog.getByRole('listitem').filter({ hasText: 'PHP 8.3.2' })).toContainText('MIT, PHP-3.01')
  await expect(dialog.getByRole('button', { name: 'Show the licence texts of PHP 8.3.2' })).toBeVisible()
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'licences-builds.png') })
})
