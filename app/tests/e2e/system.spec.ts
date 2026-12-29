// The first start, the System screen and the parts of the project
// screen that depend on the system (APP-20, APP-21). The core
// of the test has a system in memory, so the test changes nothing on this computer.
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { TrustState } from '@shared/rpc/TrustState'
import { launch, openSection, type Running } from './launch'

const windows = process.platform === 'win32'
let run: Running
test.beforeEach(async () => {
  run = await launch({}, { setup: true })
  await run.app.evaluate(({ BrowserWindow, ipcMain }) => {
    const ok = (value: unknown = null): unknown => ({ ok: true, value })
    const handle = (channel: string, work: (arg: string) => unknown): void => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (_e, arg: string) => work(arg))
    }
    const state = { helper: false, changed: false, cancel: true, trusted: new Set<string>(), path: 'off', before: [] as unknown[], refuse: '' }
    const stores = ['system', 'nss-chrome']
    const status = (): unknown => ({
      helper: { installed: state.helper, responding: state.helper, outdated: false, other_user: false },
      hosts: state.changed
        ? { state: 'changed', missing: ['docs.test'], detail: null }
        : { state: state.helper ? 'ok' : 'denied', missing: state.helper ? [] : ['docs.test'], detail: null },
    })
    const send = (): void => BrowserWindow.getAllWindows()[0]!.webContents.send('system:status', status())
    handle('system:status', status)
    handle('system:install', () => {
      if (state.cancel) {
        state.cancel = false
        return { ok: false, error: { code: 'CANCELLED', message: 'cancelled' } }
      }
      state.helper = true
      send()
      return ok()
    })
    handle('system:uninstall', () => {
      state.helper = false
      send()
      return ok()
    })
    handle('system:repair', () => {
      state.changed = false
      return status()
    })
    handle('trust:status', () =>
      ok({
        ca: { cert_path: '/ca', fingerprint: 'aa', not_before: '2026-12-13T12:00:00Z', not_after: '2036-12-13T12:00:00Z', created: false },
        node_ca: '/ca',
        stores: stores.map((store) => ({ store, state: state.trusted.has(store) ? 'trusted' : 'not-trusted' })),
      }),
    )
    // The user needs some time to answer the dialog.
    handle('trust:install', (store: string) => state.refuse === store ? { ok: false, error: { code: 'COMPANION', message: 'The helper is not there.' } } : new Promise((r) => setTimeout(() => r((state.trusted.add(store), ok({ store, state: 'trusted' }))), 1500)))
    handle('trust:remove', (store: string) =>
      state.refuse === 'remove' ? { ok: false, error: { code: 'CANCELLED', message: 'cancelled' } } : (state.trusted.delete(store), ok({ store, state: 'not-trusted' })),
    )
    handle('path:status', () => ok({ state: state.path, files: state.path === 'off' ? [] : ['/home/me/.zshrc'], before: state.path === 'off' ? [] : state.before }))
    handle('path:install', () => ((state.path = 'on'), ok()))
    handle('path:remove', () => ((state.path = 'off'), ok()))
    ;(globalThis as { path?: (path: string, before: unknown[]) => void }).path = (path, before) => Object.assign(state, { path, before })
    ;(globalThis as { refuse?: (store: string) => void }).refuse = (store) => (state.refuse = store)
    ;(globalThis as { change?: () => void }).change = () => {
      state.changed = true
      send()
    }
  })
  await run.window.reload()
})
test.afterEach(() => run.close())

const shot = async (name: string): Promise<void> => {
  if (process.env.SCREENSHOT_DIR) await run.window.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}.png`) })
}

test('the first start sets up the system, and System undoes it', async () => {
  const { window, dir } = run
  await expect(window.getByRole('heading', { name: 'Set up Webstack' })).toBeVisible()
  await expect(window.getByText(join(dir, 'data'))).toBeVisible()
  await expect(window.getByRole('navigation')).toHaveCount(0)
  await expect(window.getByText('icacls.exe')).toHaveCount(windows ? 1 : 0)
  await expect(window.getByText('that a script of "webstack" wants access')).toHaveCount(process.platform === 'darwin' ? 1 : 0)
  await shot('setup')

  await window.getByRole('button', { name: 'Change' }).click()
  await window.getByLabel('Names end in').fill('localhost')
  await window.getByLabel('Names end in').press('Enter')
  await shot('setup-defaults')
  await window.getByRole('button', { name: 'Close' }).click()
  await expect(window.getByText('use names that end in .localhost')).toBeVisible()

  // An item that is off says what does not work without it.
  await window.getByRole('switch', { name: 'HTTPS without warnings' }).click()
  await expect(window.getByText('browsers show a warning')).toBeVisible()
  await window.getByRole('button', { name: 'Set up' }).click()
  // The first dialog was closed. That is not an error, and the item stays open.
  await expect(window.getByRole('button', { name: 'Try again' })).toBeEnabled()
  await expect(window.getByRole('alert')).toHaveCount(0)
  await expect(window.getByText('You closed the dialog of the system')).toBeVisible()
  await expect(window.getByText('Done', { exact: true })).toHaveCount(0)

  await window.getByRole('switch', { name: 'HTTPS without warnings' }).click()
  const change = window.getByRole('button', { name: 'Change' })
  await window.getByRole('button', { name: 'Try again' }).click()
  await expect(window.getByText('Done', { exact: true })).toHaveCount(1)
  const place = await change.boundingBox()
  await expect(window.getByRole('status')).toContainText('Webstack waits for your answer in a dialog')
  // The text is above the screen, so nothing moves.
  expect(await change.boundingBox()).toEqual(place)
  await shot('setup-dialog')
  await expect(window.getByText('Done', { exact: true })).toHaveCount(2)
  await expect(window.getByRole('status')).toHaveCount(0)
  await window.getByRole('button', { name: 'Create the first project' }).click()
  await expect(window.getByRole('dialog', { name: 'New project' })).toBeVisible()
  expect(JSON.parse(await readFile(join(dir, 'data', 'settings.json'), 'utf8'))).toMatchObject({
    general: { setup_done: true },
    defaults: { tld: 'localhost' },
  })
  await window.getByRole('button', { name: 'Cancel' }).click()
  await expect(window.getByRole('link', { name: 'System', exact: true })).toBeVisible()

  await window.getByRole('link', { name: 'System' }).click()
  await run.app.evaluate(() => (globalThis as { change?: () => void }).change!())
  await expect(window.getByRole('link', { name: 'System 1 problem' })).toBeVisible()
  await shot('system')
  // Windows has no helper (architecture.md 9.3).
  await expect(window.getByRole('main').getByText(/helper/i)).toHaveCount(windows ? 0 : 1)
  await window.getByRole('button', { name: 'Repair' }).click()
  await expect(window.getByRole('link', { name: 'System', exact: true })).toBeVisible()

  await window.getByRole('button', { name: 'Remove all system changes' }).click()
  await expect(window.getByRole('dialog').getByRole('listitem')).toHaveCount(4)
  await window.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  await expect(window.getByRole('link', { name: 'System 2 problems' })).toBeVisible()
  await expect(window.getByText('Webstack runs without admin rights.')).toBeVisible()
})

test('a store that failed keeps the setup of HTTPS open', async () => {
  const { app, window } = run
  const item = window.getByRole('listitem').filter({ hasText: 'HTTPS without warnings' })
  await window.getByRole('switch', { name: 'Addresses such as shop.test' }).click()
  await app.evaluate(() => (globalThis as { refuse?: (store: string) => void }).refuse!('nss-chrome'))
  await window.getByRole('button', { name: 'Set up' }).click()
  await expect(item.getByRole('alert')).toContainText('The helper is not there.')
  await expect(item.getByText('Done')).toHaveCount(0)
  await app.evaluate(() => (globalThis as { refuse?: (store: string) => void }).refuse!(''))
  await window.getByRole('button', { name: 'Try again' }).click()
  await expect(item.getByText('Done')).toBeVisible()
})

test('the setup of HTTPS completes the stores that need the helper', async () => {
  const { window } = run
  const item = window.getByRole('listitem').filter({ hasText: 'HTTPS without warnings' })
  // The user closes the first dialog, so there is no helper.
  await window.getByRole('button', { name: 'Set up' }).click()
  await expect(item.getByText('Some browsers need "Addresses such as shop.test" first.')).toBeVisible()
  await expect(window.getByRole('alert')).toHaveCount(0)
  await window.getByRole('button', { name: 'Try again' }).click()
  await expect(item.getByText('Done')).toBeVisible()
  await window.getByRole('button', { name: 'Close' }).click()
  await window.getByRole('link', { name: 'System', exact: true }).click()
  await expect(window.getByText('Everything works.', { exact: true })).toBeVisible()
})

test('a closed dialog does not hide what "Remove all" changed before', async () => {
  const { app, window } = run
  await window.getByRole('button', { name: 'Not now' }).click()
  await window.getByRole('link', { name: 'System' }).click()
  await window.getByRole('button', { name: 'Trust in all browsers' }).click()
  await expect(window.getByText('Trusted', { exact: true })).toHaveCount(2)
  await app.evaluate(() => (globalThis as { refuse?: (store: string) => void }).refuse!('remove'))
  const removeAll = async (): Promise<void> => {
    await window.getByRole('button', { name: 'Remove all system changes' }).click()
    await window.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  }
  await removeAll()
  await expect(window.getByText('so nothing changed')).toBeVisible()
  await window.getByRole('button', { name: 'Turn on the commands of Webstack in terminals' }).click()
  await expect(window.getByRole('button', { name: 'Turn off the commands of Webstack in terminals' })).toBeVisible()
  await removeAll()
  await expect(window.getByText('some of the changes are still there')).toBeVisible()
  await expect(window.getByRole('button', { name: 'Turn on the commands of Webstack in terminals' })).toBeVisible()
})

test('the removal of the helper tells what goes with it', async () => {
  const { window } = run
  await window.getByRole('button', { name: 'Set up' }).click()
  await window.getByRole('button', { name: 'Try again' }).click()
  await window.getByRole('button', { name: 'Close' }).click()
  await window.getByRole('link', { name: 'System', exact: true }).click()
  const remove = window.getByRole('button', { name: windows ? 'Remove the permission for the hosts file' : 'Remove the helper' })
  await remove.click()
  const dialog = window.getByRole('dialog')
  await expect(dialog).toContainText('addresses such as shop.test do not work')
  await shot('system-remove-helper')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await remove.click()
  await dialog.getByRole('button', { name: 'Remove' }).click()
  await expect(remove).toHaveCount(0)
})

test('an earlier CA in the store of Windows can go', async () => {
  const { app, window } = run
  await app.evaluate(({ ipcMain }) => {
    let earlier = true
    const store = (): unknown => ({ store: 'windows-user', state: 'not-trusted', earlier })
    ipcMain.removeHandler('trust:status')
    ipcMain.handle('trust:status', () => ({ ok: true, value: { ca: null, node_ca: null, stores: [store()] } }))
    ipcMain.removeHandler('trust:remove')
    ipcMain.handle('trust:remove', () => ((earlier = false), { ok: true, value: store() }))
  })
  await window.getByRole('button', { name: 'Not now' }).click()
  await window.getByRole('link', { name: /^System/ }).click()
  await window.getByRole('button', { name: 'Remove all system changes' }).click()
  await expect(window.getByRole('dialog').getByRole('listitem')).toHaveCount(1)
  await window.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  await expect(window.getByRole('button', { name: 'Remove all system changes' })).toBeDisabled()
})

test('the commands of Webstack work in terminals (CLI-10)', async () => {
  const { app, window, dir } = run
  const item = window.getByRole('listitem').filter({ hasText: 'php and node on the command line' })
  for (const name of ['Addresses such as shop.test', 'HTTPS without warnings']) await window.getByRole('switch', { name }).click()
  await expect(item.getByText('Without this, a terminal does not use')).toBeVisible()
  // The lines of a different installation: the setup corrects them.
  await app.evaluate(() => (globalThis as { path?: (path: string, before: unknown[]) => void }).path!('changed', []))
  await window.reload()
  await expect(item.getByRole('switch')).toBeChecked()
  for (const name of ['Addresses such as shop.test', 'HTTPS without warnings']) await window.getByRole('switch', { name }).click()
  await window.getByRole('button', { name: 'Set up' }).click()
  await expect(item.getByText('Done')).toBeVisible()
  await shot('setup-path')
  await window.getByRole('button', { name: 'Create the first project' }).click()
  await window.getByRole('button', { name: 'Cancel' }).click()

  await window.getByRole('link', { name: /^System/ }).click()
  await expect(window.getByRole('main')).toContainText('/home/me/.zshrc')
  await app.evaluate(() => (globalThis as { path?: (path: string, before: unknown[]) => void }).path!('changed', [{ command: 'php', path: '/opt/php/bin/php' }]))
  await window.getByRole('button', { name: 'Check again' }).click()
  await expect(window.getByText('A terminal does not use the versions of your projects')).toBeVisible()
  await expect(window.getByRole('main')).toContainText('php: /opt/php/bin/php')
  await shot('system-path-problem')
  await window.getByRole('button', { name: 'Repair' }).click()
  await expect(window.getByRole('main')).toContainText(windows ? 'Windows always uses the Path of the system first.' : 'A different file of your shell')
  await shot('system-path')
  await window.getByRole('button', { name: 'Turn off' }).first().click()
  await expect(window.getByRole('button', { name: 'Turn on the commands of Webstack in terminals' })).toBeVisible()

  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('link', { name: 'Command line' }).or(window.getByRole('tab', { name: 'Command line' })).or(window.getByRole('button', { name: 'Command line' })).first().click()
  await window.getByRole('switch', { name: 'Database programs' }).click()
  await expect.poll(async () => (JSON.parse(await readFile(join(dir, 'data', 'settings.json'), 'utf8')) as { shims: unknown }).shims).toEqual({ php: true, node: true, database: true })
  await shot('settings-command-line')
})

test('items that are not set up stay open on the window and in the project', async () => {
  const { window, dir } = run
  await window.getByRole('button', { name: 'Not now' }).click()
  await expect(window.getByRole('link', { name: /System \d problems/ })).toBeVisible()
  await window.reload()
  await expect(window.getByText('No projects yet.')).toBeVisible()

  await mkdir(join(dir, 'docs'))
  await window.evaluate(
    (root) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', {
        name: 'Docs', root, mode: 'static',
      }),
    join(dir, 'docs'),
  )
  await window.reload()
  await window.getByRole('link', { name: 'Docs' }).last().click()
  await expect(window.getByRole('main').getByText('These hostnames do not work yet: docs.test')).toBeVisible()
  await openSection(window, 'Address and HTTPS')
  await expect(window.getByText('Browsers show a warning for HTTPS')).toBeVisible()
  await expect(window.getByText(/^Valid until \d{4}-\d\d-\d\d\./)).toBeVisible()
  await window.getByRole('button', { name: 'Make a new one' }).click()
  await expect(window.getByRole('button', { name: 'Make a new one' })).toBeEnabled()
  await expect(window.getByRole('alert')).toHaveCount(0)
  await shot('hostnames')
  await window.getByRole('main').getByRole('link', { name: 'Open System' }).first().click()
  await expect(window.getByRole('heading', { name: 'System', exact: true })).toBeVisible()
})

test('a system without the Visual C++ runtime offers to install it', async () => {
  const { app, window } = run
  const send = (version: string | null): Promise<void> =>
    app.evaluate(({ BrowserWindow }, v) => {
      const dep = { id: 'vcruntime', name: 'Visual C++ runtime', version: v, minimum: '14.44', ok: v !== null, needed_by: [] }
      const catalog = { checking: false, fetched_at: '2026-12-21T12:00:00Z', expired: false, error: null }
      BrowserWindow.getAllWindows()[0]!.webContents.send('runtimes:change', { catalog, packages: [], sysdeps: [dep] })
    }, version)
  const item = window.getByRole('listitem').filter({ hasText: 'Microsoft Visual C++ runtime' })
  await expect(window.getByRole('heading', { name: 'Set up Webstack' })).toBeVisible()
  await expect(item).toHaveCount(0)
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('runtimes:install-sysdep')
    ipcMain.handle('runtimes:install-sysdep', (_e, id: string) => ((globalThis as { installed?: string }).installed = id, { ok: true, value: null }))
  })
  await send(null)
  await expect(item.getByRole('link', { name: 'Microsoft licence terms apply' })).toBeVisible()
  await window.getByRole('switch', { name: 'Addresses such as shop.test' }).click()
  await window.getByRole('switch', { name: 'HTTPS without warnings' }).click()
  await window.getByRole('button', { name: 'Set up' }).click()
  await expect.poll(() => app.evaluate(() => (globalThis as { installed?: string }).installed)).toBe('vcruntime')
  // The user closes the dialog of Windows.
  await app.evaluate(({ BrowserWindow }) => {
    const failed = { id: 'v-1', package: 'vcruntime', line: '', name: 'Visual C++ runtime', version: '', total: 0, state: 'failed', phase: 'download', bytes: 0, error: 'You closed the dialog.' }
    BrowserWindow.getAllWindows()[0]!.webContents.send('downloads:change', [failed])
  })
  await expect(item.getByRole('alert')).toHaveText('You closed the dialog.')
  await send('14.51')
  await expect(item.getByText('Done')).toBeVisible()
})

test('the Firefox profiles show what they need (TLS-3)', async () => {
  const { app, window } = run
  const show = async (state: TrustState): Promise<void> => {
    await app.evaluate(({ ipcMain }, s) => {
      ipcMain.removeHandler('trust:status')
      ipcMain.handle('trust:status', () => ({ ok: true, value: { ca: null, stores: [{ store: 'firefox-profiles', state: s }] } }))
    }, state)
    await window.reload()
  }
  await window.getByRole('button', { name: 'Not now' }).click()
  await window.getByRole('link', { name: /^System/ }).click()
  const trust = window.getByRole('button', { name: 'Trust the local CA in Firefox profiles' })
  await show('needs-certutil')
  await expect(window.getByRole('main')).toContainText('Webstack first downloads the tool certutil')
  await expect(trust).toBeEnabled()
  await show('not-needed')
  await expect(window.getByRole('main')).toContainText('Not necessary.')
  await expect(trust).toHaveCount(0)
})
