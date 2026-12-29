// Starts the built app with its own empty data folder.
// WEBSTACK_EXE=<path of a packaged app executable> tests the packaged app.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { _electron as electron, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'

export interface Running {
  app: ElectronApplication
  window: Page
  /** A temporary folder for the test. The data folder is in it. */
  dir: string
  /** Starts the app again with the same data folder. */
  restart: () => Promise<void>
  /** Quits the app and keeps the data folder. */
  quit: () => Promise<void>
  close: () => Promise<void>
}

/** `setup`: show the first setup. `online`: use the published catalog. Other tests start without them. */
export async function launch(more: Record<string, string> = {}, { setup = false, online = false } = {}): Promise<Running> {
  const exe = process.env.WEBSTACK_EXE
  // The test must not touch the real data folder.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'webstack-e2e-')))
  const data = join(dir, 'data')
  await mkdir(data)
  // It must not change the hosts file of this computer.
  await writeFile(join(data, 'settings.json'), JSON.stringify({ schema: 1, general: { setup_done: !setup }, network: { hosts_file: false } }))
  // Its own profile too: the app runs once per profile, and tests run at the same time.
  const profile = join(dir, 'profile')
  await mkdir(profile)
  // Without WEBSTACK_DATA, the app uses the folder that the user selected.
  await writeFile(join(profile, 'data-folder.json'), JSON.stringify({ schema: 1, path: data }))
  const flags = [`--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : [])]
  // No real catalog, so the result does not depend on the network or on the published builds.
  const offline: Record<string, string> = online ? {} : { ALL_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' }
  const env = { ...(process.env as Record<string, string>), ...offline, WEBSTACK_DATA: data, ...more }
  const ended = new Set<ElectronApplication>()
  const start = async () => {
    const app = await electron.launch(
      // `null`: Playwright does not replace the colour scheme of the app.
      { ...(exe ? { executablePath: exe, args: flags } : { args: [join(import.meta.dirname, '../..'), ...flags] }), env, colorScheme: null },
    )
    app.once('close', () => ended.add(app))
    return { app, window: await app.firstWindow() }
  }
  // Nobody answers the question about the projects that run, so the test says "Quit".
  const quit = async () => {
    await run.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false })
    }).catch(() => undefined)
    if (!ended.has(run.app)) await untilClosed(run, () => run.app.close())
  }
  const run: Running = {
    ...(await start()),
    dir,
    quit,
    restart: async () => {
      await quit()
      Object.assign(run, await start())
    },
    close: async () => {
      await quit()
      // Windows keeps a file of a program that just ended for a moment.
      await rm(dir, { recursive: true, force: true, maxRetries: 10 })
    },
  }
  return run
}

/** Waits for the end of the app after `action`. If the app does not end, the error says what it does. */
export async function untilClosed({ app, dir }: Running, action: () => Promise<unknown>): Promise<void> {
  // A test with a long limit has real servers, which need more time to stop.
  const closed = app.waitForEvent('close', { timeout: Math.max(20_000, test.info().timeout / 2) })
  await Promise.all([closed, action()]).catch(async (e: Error) => {
    const output = (program: string, ...args: string[]): Promise<string> =>
      promisify(execFile)(program, args, { timeout: 5000, maxBuffer: 1e7 }).then((r) => r.stdout, String)
    const windows = app.windows().filter((w) => !w.isClosed()).map((w) => w.url())
    const programs = process.platform === 'win32' ? '' : (await output('ps', '-axo', 'pid,ppid,etime,command')).split('\n').filter((line) => line.includes(dir)).join('\n')
    const stack = process.platform === 'darwin' ? await output('sample', String(app.process().pid), '1') : ''
    const log = await readFile(join(dir, 'data/logs/app/app.log'), 'utf8').catch(String)
    // If not, the test runner also waits for its end.
    app.process().kill('SIGKILL')
    throw new Error([e.message, `windows: ${windows.join(', ')}`, programs, log, stack.slice(0, 12_000)].join('\n'), { cause: e })
  })
}

/** Selects an entry of a list box. */
export async function choose(list: Locator, option: string): Promise<void> {
  await list.click()
  await list.page().getByRole('option', { name: option, exact: true }).click()
}

/** Opens a section of the settings of a project, on the project screen. */
export async function openSection(window: Page, name: string): Promise<void> {
  await window.getByRole('tab', { name: 'Settings' }).click()
  await window.getByRole('navigation', { name: 'Settings of the project' }).getByRole('link', { name }).click()
}
