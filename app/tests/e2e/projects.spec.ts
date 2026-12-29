// The user creates, changes and removes a project in the window (APP-1, APP-2).
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { choose, launch, openSection, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
})
test.afterEach(() => run.close())

const saved = async (id: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(run.dir, 'data', 'projects', `${id}.json`), 'utf8')) as Record<string, unknown>

/** Answers the next folder dialogs, because a test cannot use the system dialog. */
const answerDialog = (folder: string): Promise<void> =>
  run.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (...args: unknown[]) => {
      ;(globalThis as { title?: string }).title = (args.at(-1) as Electron.OpenDialogOptions).title
      return Promise.resolve({ canceled: false, filePaths: [path] })
    }
  }, folder)
const dialogTitle = (): Promise<string | undefined> => run.app.evaluate(() => (globalThis as { title?: string }).title)

test('new empty folder: create, settings, remove', async () => {
  const { window, dir } = run
  const settings = window.getByRole('link', { name: 'Settings' })
  await settings.click()
  await window.getByRole('link', { name: 'New projects' }).click()
  await window.getByLabel('Projects folder').fill(join(dir, 'sites'))
  await window.getByLabel('Projects folder').press('Enter')
  // A new project uses the saved folder, and a save can be slow.
  await expect
    .poll(() => readFile(join(dir, 'data', 'settings.json'), 'utf8').then(JSON.parse, () => null))
    .toMatchObject({ defaults: { projects_folder: join(dir, 'sites') } })
  await window.getByRole('link', { name: 'All projects' }).click()

  await window.getByRole('button', { name: 'Create a project' }).click()
  await window.getByLabel('Name').fill('Il mio Shop')
  await expect(window.getByRole('textbox', { name: 'Folder' })).toHaveValue(join(dir, 'sites', 'il-mio-shop'))
  await expect(window.getByRole('dialog')).toContainText('https://il-mio-shop.test')
  await window.getByRole('button', { name: 'Create project' }).click()

  await expect(window.getByRole('heading', { name: 'Il mio Shop' })).toBeVisible()
  expect(await readdir(join(dir, 'sites'))).toEqual(['il-mio-shop'])
  expect(await saved('il-mio-shop')).toMatchObject({ mode: 'php', https: 'redirect', hostnames: ['il-mio-shop.test'] })

  await window.getByRole('tab', { name: 'Settings' }).click()
  await window.getByLabel('Public folder', { exact: true }).fill('../out')
  await window.getByLabel('Public folder', { exact: true }).press('Enter')
  await expect(window.getByRole('alert')).toContainText('must be a folder inside the project')
  await window.getByLabel('Public folder', { exact: true }).fill('public')
  await window.getByLabel('Public folder', { exact: true }).press('Enter')
  await expect(window.getByRole('alert')).toHaveCount(0)
  await window.getByRole('radio', { name: 'Apache' }).click()
  await expect(window.getByRole('radio', { name: 'Apache' })).toBeChecked()
  await choose(window.getByLabel('Requests that match no file'), 'Laravel, Symfony (index.php)')
  await window.getByRole('switch', { name: 'Compression' }).click()
  await expect(window.getByRole('switch', { name: 'Compression' })).not.toBeChecked()
  // A changed value shows its default, and one click gives it back.
  await window.getByLabel('Largest upload').fill('128')
  await window.getByLabel('Largest upload').press('Enter')
  await window.getByRole('button', { name: 'Largest upload: use the default again (64 MB)' }).click()
  await expect(window.getByRole('spinbutton', { name: 'Largest upload' })).toHaveValue('64')
  await window.getByLabel('Header name').fill('X-Test')
  await window.getByLabel('Value').fill('1')
  await window.getByRole('button', { name: 'Add' }).last().click()
  await expect(window.getByText('X-Test: 1')).toBeVisible()
  await expect
    .poll(() => saved('il-mio-shop'))
    .toMatchObject({
      server: { type: 'apache' },
      web: { document_root: 'public', url_handling: 'front-controller', compression: false, headers: [{ name: 'X-Test', value: '1' }] },
    })

  await openSection(window, 'PHP')
  await choose(window.getByLabel('PHP version'), '8.3')
  await window.getByLabel('Memory limit').fill('512M')
  await window.getByLabel('Memory limit').press('Enter')
  await window.getByLabel('Workers').fill('0')
  await window.getByLabel('Workers').press('Enter')
  await expect(window.getByRole('alert')).toBeVisible()
  await expect.poll(() => saved('il-mio-shop')).toMatchObject({ php: { line: '8.3', settings: { memory_limit: '512M' }, workers: 5 - Number(process.platform === 'win32') } })

  await openSection(window, 'Address and HTTPS')
  await window.getByLabel('New address').fill('shop.dev')
  await window.getByLabel('New address').press('Enter')
  await expect(window.getByText('browsers force HTTPS')).toBeVisible()
  await window.getByRole('button', { name: 'Make shop.dev the main address' }).click()
  await choose(window.getByLabel('HTTPS', { exact: true }), 'Off')
  await expect.poll(() => saved('il-mio-shop')).toMatchObject({ https: 'off', hostnames: ['shop.dev', 'il-mio-shop.test'] })

  await window.getByRole('button', { name: 'More actions' }).click()
  await window.getByRole('menuitem', { name: 'Remove from Webstack' }).click()
  await expect(window.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await window.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  await expect(window.getByText('No projects yet.')).toBeVisible()
  // The project folder stays (PRJ-50).
  expect(await readdir(join(dir, 'sites'))).toEqual(['il-mio-shop'])
})

test('existing folder: refused inside a project, missing folder, open in browser', async () => {
  const { app, window, dir } = run
  const blog = join(dir, 'blog')
  await mkdir(join(blog, 'inner'), { recursive: true })
  await answerDialog(blog)
  await window.getByRole('button', { name: 'Add an existing folder' }).click()
  await window.getByRole('button', { name: 'Browse' }).click()
  await expect.poll(dialogTitle).toBe('Project folder')
  await window.getByRole('button', { name: 'Create project' }).click()
  await expect(window.getByRole('heading', { name: 'blog' })).toBeVisible()

  await app.evaluate(({ shell }) => {
    shell.openExternal = (url) => {
      ;(globalThis as { opened?: string }).opened = url
      return Promise.resolve()
    }
  })
  await window.getByRole('button', { name: 'Open in browser' }).click()
  await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string }).opened)).toBe('https://blog.test/')

  await answerDialog(join(blog, 'inner'))
  await window.getByRole('button', { name: 'New project' }).click()
  // The user can type a different name at once.
  await expect.poll(() => window.evaluate(() => (globalThis as unknown as { getSelection(): object }).getSelection().toString())).toBe('New project')
  await window.getByText('Existing folder', { exact: true }).click()
  await window.getByRole('button', { name: 'Browse' }).click()
  await window.getByRole('button', { name: 'Create project' }).click()
  await expect(window.getByRole('alert')).toContainText('is in the folder of the project "blog"')
  await window.getByRole('button', { name: 'Cancel' }).click()

  const findFolder = window.getByRole('button', { name: 'Find folder' })
  // The start finds that the folder is gone, also while the window keeps the focus. If the app reads the projects
  // before the click, for example because the window gets the focus, it finds this itself and "Start" is not there.
  const startWithoutFolder = () => expect(async () => {
    if (!await findFolder.isVisible())
      await window.getByRole('main').getByRole('button', { name: 'Start', exact: true }).click({ timeout: 1000 })
    await expect(findFolder).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 10_000 })
  await rename(blog, join(dir, 'moved'))
  await startWithoutFolder()
  // The app finds the folder again without a new focus.
  await rename(join(dir, 'moved'), blog)
  await expect(findFolder).toHaveCount(0, { timeout: 15_000 })
  await rename(blog, join(dir, 'moved'))
  await startWithoutFolder()
  await answerDialog(join(dir, 'moved'))
  await findFolder.click()
  await expect.poll(() => saved('blog')).toMatchObject({ root: join(dir, 'moved') })
  await expect(findFolder).toHaveCount(0)
})

test('existing folder: shows and uses what the folder has (PRJ-22, PRJ-16)', async () => {
  const { dir } = run
  const root = join(dir, 'Web app')
  await mkdir(root)
  await writeFile(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.28.0', scripts: { dev: 'next dev' }, dependencies: { next: '16' } }))
  // Without a catalog, the menu has no Node lines.
  await run.window.evaluate("webstack.invoke('settings:update', { defaults: { node_line: '24' } })")
  await run.restart()
  const { window } = run
  await answerDialog(root)
  await window.getByRole('button', { name: 'Add an existing folder' }).click()
  await window.getByRole('button', { name: 'Browse' }).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Webstack found these settings' })).toBeVisible()
  await expect(dialog.getByText('Next.js')).toBeVisible()
  await expect(dialog.getByText('Node 24, pnpm')).toBeVisible()
  await expect(dialog.getByText('pnpm run dev -H {hostname}')).toBeVisible()
  await dialog.getByRole('button', { name: 'Change' }).click()
  await expect(dialog.getByLabel('Command')).toHaveValue('pnpm run dev -H {hostname}')
  await dialog.getByLabel('Command').fill('pnpm run dev')
  await dialog.getByRole('button', { name: 'Hide' }).click()
  await dialog.getByRole('checkbox', { name: 'Then run pnpm install' }).uncheck()
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(window.getByRole('heading', { name: 'Web app' })).toBeVisible()
  expect(await saved('web-app')).toMatchObject({
    mode: 'proxy',
    php: null,
    node: { line: '24', pm: 'pnpm', pm_line: '10' },
    proxy_command: 'next',
    commands: [{ id: 'next', kind: 'process', cmd: 'pnpm run dev' }, { id: 'pnpm-install', kind: 'task', cmd: 'pnpm install' }],
  })
})

test('existing folder: says that the typed path is wrong when the user leaves the field', async () => {
  const { window, dir } = run
  await window.getByRole('button', { name: 'New project' }).first().click()
  const dialog = window.getByRole('dialog')
  await dialog.getByText('Existing folder', { exact: true }).click()
  const folder = dialog.getByLabel('Folder', { exact: true })
  const wrong = dialog.getByText('does not exist.')
  await folder.click()
  await window.keyboard.type(join(dir, 'nothing'))
  // The window loses the focus and gets it back.
  await folder.evaluate((e) => {
    e.dispatchEvent(new Event('change', { bubbles: true }))
    e.dispatchEvent(new Event('blur'))
  })
  // The app read the folder.
  await expect(dialog.getByText('https://nothing.test')).toBeVisible()
  await expect(wrong).toHaveCount(0)
  await window.keyboard.press('Tab')
  await expect(wrong).toBeVisible()

  // The button shows its error in a small window too.
  await dialog.getByRole('button', { name: 'Change' }).click()
  await window.setViewportSize({ width: 800, height: 420 })
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(dialog.getByRole('alert')).toBeInViewport()
})

test('the theme setting changes the colours (APP-5)', async () => {
  const { window } = run
  const dark = (): Promise<boolean> => window.evaluate("matchMedia('(prefers-color-scheme: dark)').matches")
  await window.getByRole('link', { name: 'Settings' }).click()
  await choose(window.getByLabel('Theme'), 'Dark')
  await expect.poll(dark).toBe(true)
  await choose(window.getByLabel('Theme'), 'Light')
  await expect.poll(dark).toBe(false)
})

test('custom PHP extensions: refuse, turn off, remove (PHP-12)', async () => {
  const root = join(run.dir, 'shop')
  await mkdir(root)
  await run.window.evaluate(`webstack.invoke('projects:create', ${JSON.stringify({ name: 'Shop', root, mode: 'php', php_line: '8.3' })})`)
  const project = (await saved('shop')) as { php: object }
  const custom_extensions = [
    { id: 'one', file: 'one.so', type: 'php', line: '8.3', on: true },
    { id: 'old', file: 'old.so', type: 'php', line: '8.2', on: true },
  ]
  await writeFile(join(run.dir, 'data/projects/shop.json'), JSON.stringify({ ...project, php: { ...project.php, custom_extensions } }))
  await run.restart()
  const { window } = run
  await window.getByRole('link', { name: 'Shop' }).last().click()
  await openSection(window, 'PHP')
  const list = window.getByRole('region', { name: 'Custom extensions' })
  await expect(list).toContainText('for PHP 8.3')
  await expect(list).toContainText('Only for PHP 8.2. Add a file that is compiled for PHP 8.3.')
  if (process.env.SCREENSHOT_DIR) {
    await list.scrollIntoViewIfNeeded()
    await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'custom-extensions.png') })
  }

  const file = join(run.dir, process.platform === 'win32' ? 'php_new.dll' : 'new.so')
  await writeFile(file, 'x')
  await answerDialog(file)
  await list.getByRole('button', { name: 'Add a file' }).click()
  await expect(list.getByRole('alert')).toContainText('PHP 8.3 is not installed.')
  await expect(list.getByRole('listitem')).toHaveCount(2)

  await list.getByRole('checkbox', { name: 'old.so' }).click()
  await expect(list.getByRole('checkbox', { name: 'old.so' })).not.toBeChecked()
  // PHP 8.3 cannot load it.
  await expect(list.getByRole('checkbox', { name: 'old.so' })).toBeDisabled()
  await expect(list.getByRole('alert')).toHaveCount(0)
  await list.getByRole('button', { name: 'Remove one.so' }).click()
  const question = window.getByRole('dialog', { name: 'Remove "one.so"?' })
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await question.getByRole('button', { name: 'Remove' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect.poll(() => saved('shop')).toMatchObject({ php: { custom_extensions: [{ id: 'old', on: false }] } })
})

test('a new project with the settings of a project (PRJ-46)', async () => {
  const { window, dir } = run
  const root = join(dir, 'shop')
  await mkdir(root)
  const project = {
    name: 'Shop', root, mode: 'static', hostnames: ['shop.test', 'www.shop.test'], web: { document_root: 'public' },
    commands: [{ id: 'api', name: 'API', kind: 'process', cmd: 'api', serves_http: { port: 3000, fixed: true } }],
  }
  await window.evaluate(`webstack.invoke('projects:create', ${JSON.stringify(project)})`)
  await window.getByRole('link', { name: 'Shop' }).last().click()
  await window.getByRole('main').getByRole('button', { name: 'More actions' }).first().click()
  await window.getByRole('menuitem', { name: 'Duplicate settings' }).click()

  const dialog = window.getByRole('dialog', { name: 'New project with the settings of Shop' })
  await expect(dialog.getByLabel('Name')).toHaveValue('Shop copy')
  await expect(dialog.getByLabel('Address')).toHaveValue('shop-copy.test')
  await expect(dialog.getByRole('status')).toContainText('"API" always uses the port 3000')
  await dialog.getByRole('textbox', { name: 'Folder' }).fill(root)
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(dialog.getByRole('alert')).toContainText('is the folder of the project "Shop"')

  await dialog.getByLabel('Name').fill('Blog')
  await expect(dialog.getByLabel('Address')).toHaveValue('blog.test')
  await dialog.getByRole('textbox', { name: 'Folder' }).fill(join(dir, 'sites', 'blog'))
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'duplicate.png') })
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(window.getByRole('heading', { name: 'Blog' })).toBeVisible()
  await expect(dialog).toHaveCount(0)
  expect(await saved('blog')).toMatchObject({ root: join(dir, 'sites', 'blog'), hostnames: ['blog.test', 'www.blog.test'], web: { document_root: 'public' } })
  expect(await readdir(join(dir, 'sites'))).toEqual(['blog'])
})
