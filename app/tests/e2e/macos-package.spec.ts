// Tests an installed package on a Mac that nobody uses: real data folder, helper,
// keychain, hosts file and ports. It changes the system, so it runs only with
// PACKAGE_TEST=<folder for the results>. A part that fails does not stop the rest.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { _electron as electron, chromium, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { IpcChannel, IpcInvokeMap } from '@shared/ipc'
import type { Project } from '@shared/project'
import { connection, isDatabase, type InstanceView, type ServiceId } from '@shared/service'

const out = process.env.PACKAGE_TEST ?? ''
test.skip(!out, 'only with PACKAGE_TEST=<folder>')

const mac = process.platform === 'darwin'
const EXE = process.env.WEBSTACK_EXE ?? '/Applications/Webstack.app/Contents/MacOS/Webstack'
const COMPANION = mac ? '/Applications/Webstack.app/Contents/Resources/bin/webstack' : join(EXE, '../resources/bin/webstack')
const PROFILE = mac ? join(homedir(), 'Library/Application Support/Webstack') : join(homedir(), '.config/Webstack')
const DATA = mac ? PROFILE : join(homedir(), '.local/share/webstack')
const WORK = join(homedir(), 'webstack-test')
const PASSWORD = process.env.TEST_PASSWORD ?? ''
/** A different administrator than the user of the session. */
const ADMIN = process.env.TEST_USER

const run = async (file: string, args: string[], timeout = 60_000, env?: NodeJS.ProcessEnv): Promise<string> => {
  const r = await promisify(execFile)(file, args, { timeout, maxBuffer: 1e8, ...(env ? { env } : {}) }).catch((e: Error & { stdout?: string; stderr?: string }) => {
    throw new Error(`${file} ${args.join(' ').slice(0, 300)}: ${e.message}\n${e.stdout}\n${e.stderr}`)
  })
  return `${r.stdout}${r.stderr}`
}
const sh = (script: string, timeout?: number): Promise<string> => run('/bin/bash', ['-c', script], timeout)
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

let app: ElectronApplication
let window: Page
let data = DATA
const results: string[] = []
const notes: string[] = []
const note = (text: string): void => {
  notes.push(text)
  console.log(`    ${text}`)
}
const only = process.env.PACKAGE_ROWS?.split(';')
async function row(id: string, name: string, work: () => Promise<void>, macOnly = false): Promise<void> {
  if ((macOnly && !mac) || (only && !only.includes(id))) return
  notes.length = 0
  const from = Date.now()
  let result = 'pass'
  try {
    // A row that failed can leave the app closed.
    if ((window as Page | undefined)?.isClosed()) {
      await sh('pkill -KILL -f "Webstack.app/Contents/MacOS/Webstac[k]"').catch(() => undefined)
      await pause(5000)
      await start()
    }
    await test.step(`${id} ${name}`, work)
  } catch (e) {
    result = `FAIL: ${(e as Error).message.replaceAll(String.fromCharCode(27), '').slice(0, 1800)}`
    result += `\n${JSON.stringify(e, ['stderr', 'stdout']).slice(0, 1500)}`
    if (mac) await run('/usr/sbin/screencapture', ['-x', join(out, `fail-${id}.png`)]).catch(() => undefined)
    await window.screenshot({ path: join(out, `fail-${id}-window.png`), timeout: 5000 }).catch(() => undefined)
  }
  const line = `## ${id} ${name}\n${result} (${Math.round((Date.now() - from) / 1000)} s)\n${notes.map((n) => `- ${n}\n`).join('')}`
  results.push(line)
  console.log(line)
  await appendFile(join(out, 'results.md'), `${line}\n`)
}

/** Answers the password dialogs of macOS, as a user does. */
let answer: 'accept' | 'cancel' = 'accept'
let dialogs = 0
let watching = true
let last = ''
let again = 0
const SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain'
async function watchDialogs(): Promise<void> {
  const script = `tell application "System Events"
    repeat with n in {"SecurityAgent", "coreautha", "LocalAuthenticationRemoteService"}
      if exists process n then
        if (count of windows of process n) > 0 then return n as text
      end if
    end repeat
    return ""
  end tell`
  while (watching) {
    const name = (await run('/usr/bin/osascript', ['-e', script], 20_000).catch((e: Error) => `? ${e.message}`)).trim()
    if (name.startsWith('?')) await appendFile(join(out, 'dialogs.log'), `${name}\n`)
    else if (name) {
      dialogs++
      if (dialogs <= 40) await run('/usr/sbin/screencapture', ['-x', join(out, `dialog-${dialogs}-${answer}.png`)]).catch(() => undefined)
      const texts = await run('/usr/bin/osascript', ['-e', `tell application "System Events" to get value of every static text of window 1 of process "${name}"`]).catch(String)
      await appendFile(join(out, 'dialogs.log'), `${dialogs} ${answer} ${name}: ${texts}\n`)
      // The field of the password has the focus. The one of the name is before it.
      const other = ADMIN ? `keystroke tab using shift down\ndelay 0.3\nkeystroke "a" using command down\nkeystroke "${ADMIN}"\ndelay 0.3\nkeystroke tab\ndelay 0.3\n` : ''
      const keys = `set frontmost of process "${name}" to true\ndelay 0.5\n` + (answer === 'cancel' || (ADMIN && texts.includes('Certificate Trust')) ? 'key code 53' : `${other}keystroke ${JSON.stringify(PASSWORD)}\ndelay 0.3\nkey code 36`)
      await run('/usr/bin/osascript', ['-e', `tell application "System Events"\n${keys}\nend tell`]).catch((e: Error) => appendFile(join(out, 'dialogs.log'), `${e.message}\n`))
      await pause(400)
      if (dialogs <= 40) await run('/usr/sbin/screencapture', ['-x', join(out, `dialog-${dialogs}-after.png`)]).catch(() => undefined)
      await pause(2100)
      // The dialog did not take the keys. A window that the user closes gives the same answer to the app.
      again = name === last ? again + 1 : 0
      last = name
      if (again >= 4) {
        await appendFile(join(out, 'dialogs.log'), 'The dialog does not take the password: it is closed.\n')
        await run('/usr/bin/osascript', ['-e', 'tell application "System Events" to key code 53']).catch(() => undefined)
        again = 0
      }
    } else last = ''
    await pause(700)
  }
}

async function start(env: Record<string, string> = {}): Promise<void> {
  const own = Object.fromEntries(Object.entries(process.env as Record<string, string>).filter(([k]) => k !== 'WEBSTACK_DATA'))
  app = await electron.launch({ executablePath: EXE, args: mac ? [] : ['--no-sandbox'], env: { ...own, ...env }, colorScheme: null, timeout: 60_000 })
  window = await app.firstWindow()
  await expect(window.locator('main, [role=main], h1').first()).toBeVisible({ timeout: 30_000 })
}
/** Ends the app, with "Quit" for the question about the projects that run. */
async function quit(): Promise<void> {
  await app.evaluate(({ dialog }) => void (dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false })))
  await app.close()
}
const call = <C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<IpcInvokeMap[C]['result']> =>
  window.evaluate(
    ([c, a]) => (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke(c, ...a),
    [channel, args as unknown[]] as const,
  ) as Promise<IpcInvokeMap[C]['result']>
/** The value of a call that must work. */
async function ok<C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<Extract<IpcInvokeMap[C]['result'], { ok: true }>['value']> {
  const r = (await call(channel, ...args)) as { ok: boolean; value: never; error?: unknown }
  if (!r.ok) throw new Error(`${channel} ${JSON.stringify(args).slice(0, 300)}: ${JSON.stringify(r.error)}`)
  return r.value
}
const project = async (id: string): Promise<Project> => (await call('projects:list')).projects.find((p) => p.project.id === id)!.project
const status = async (id: string) => (await call('projects:statuses')).find((s) => s.id === id)
const isUp = (id: string, timeout = 120_000): Promise<void> => expect.poll(() => status(id), { timeout }).toMatchObject({ state: 'running', problem: null })
const instance = async (id: string): Promise<InstanceView> => (await call('services:list')).instances.find((i) => i.id === id)!
const instanceIs = (id: string, state: string): Promise<void> => expect.poll(async () => (await instance(id)).state, { timeout: 90_000 }).toBe(state)
const appLog = (): Promise<string> => readFile(join(data, 'logs/app/app.log'), 'utf8')
const processes = async (): Promise<string[]> => (await sh('ps -axo pid=,ppid=,command=')).split('\n').filter((l) => (l.includes(data) || l.includes('Webstack.app/') || l.includes('linux-unpacked/')) && !/macos-package|playwright|bash -c/.test(l))

/** The page as a program gets it: hosts file, port 443 and the CA of the app. Linux: without the helper. */
async function page(project: Pick<Project, 'hostnames'>, path = ''): Promise<string> {
  const name = project.hostnames[0]!
  if (mac) return run('/usr/bin/curl', ['-sS', '--max-time', '60', '--cacert', join(data, 'ca/root.pem'), `https://${name}/${path}`])
  const { https } = await call('router:status')
  return run('curl', ['-sSk', '--noproxy', '*', '--resolve', `${name}:${https}:127.0.0.1`, `https://${name}:${https}/${path}`])
}

/** Opens an address with a WebDriver, and returns the text of the page. The browser refuses a certificate that is not trusted. */
async function webdriver(program: string, args: string[], port: number, capabilities: object, url: string, shot: string, script = 'return document.body.innerText'): Promise<string> {
  const driver = spawn(program, args, { stdio: 'ignore' })
  const send = async (method: string, path: string, body?: object): Promise<unknown> => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
    const { value } = (await r.json()) as { value: { error?: string; message?: string } | string }
    if (typeof value === 'object' && value?.error) throw new Error(`${value.error}: ${value.message}`)
    return value
  }
  try {
    await expect.poll(() => send('GET', '/status').then(() => true, () => false), { timeout: 30_000 }).toBe(true)
    const { sessionId } = (await send('POST', '/session', { capabilities: { alwaysMatch: { acceptInsecureCerts: false, ...capabilities } } })) as { sessionId: string }
    try {
      await send('POST', `/session/${sessionId}/url`, { url })
      await writeFile(join(out, shot), Buffer.from((await send('GET', `/session/${sessionId}/screenshot`)) as string, 'base64'))
      return (await send('POST', `/session/${sessionId}/execute/sync`, { script, args: [] })) as string
    } finally {
      await send('DELETE', `/session/${sessionId}`).catch(() => undefined)
    }
  } finally {
    driver.kill()
  }
}

/** PHP that writes and reads the services of the project. */
async function shopPage(id: string): Promise<string> {
  const { instances } = await call('services:list')
  const parts = (await project(id)).services.map(({ instance: i, account }) => {
    const view = instances.find((x) => x.id === i)!
    const c = connection(view, account)
    if (view.service === 'redis') return `$r = new Redis(); $r->connect('${c.host}', ${c.port}); if (isset($_GET['add'])) $r->set('k', 'v'); echo "redis ", $r->get('k'), "\\n";`
    if (!isDatabase(view.service)) return ''
    return `$db = new PDO('${view.service === 'postgresql' ? 'pgsql' : 'mysql'}:host=${c.host};port=${c.port};dbname=${c.database}', '${c.user}', '${c.password}', [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$db->exec('CREATE TABLE IF NOT EXISTS t (n int)'); if (isset($_GET['add'])) $db->exec('INSERT INTO t VALUES (1), (2), (3)');
echo "${view.service} ", $db->query('SELECT count(*) FROM t')->fetchColumn(), "\\n";`
  })
  return `<?php\nheader('content-type: text/plain');\nif (isset($_GET['mail'])) exit(@mail('to@example.com', 'Hello', "It works.\\n", 'From: from@example.com') ? 'sent' : 'not sent');\nif (isset($_GET['ext'])) exit(extension_loaded($_GET['ext']) ? 'loaded' : 'missing');\n${parts.join('\n')}`
}
const ROWS = 'mysql 3\npostgresql 3\nredis v\n'

const shutdowns = async (id: string): Promise<number> =>
  (await readFile(join(data, 'logs/instances', id, 'server.log'), 'utf8')).match(/shutdown complete\b|database system is shut down/gi)?.length ?? 0
const databases = ['mysql-9.7-shared', 'postgresql-19-shared']
const allShutdowns = (): Promise<number[]> => Promise.all(databases.map(shutdowns))

test('the installed package', async () => {
  test.setTimeout(75 * 60_000)
  await mkdir(out, { recursive: true })
  await mkdir(WORK, { recursive: true })
  const watcher = mac ? watchDialogs() : null
  const hostsBefore = await readFile('/etc/hosts', 'utf8')
  try {
    await row('N1', 'Version and signature', async () => {
      expect((await run(COMPANION, ['--version'])).trim()).toBe('webstack 0.9.0')
      if (!mac) return
      const bundle = '/Applications/Webstack.app'
      expect(await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', `${bundle}/Contents/Info.plist`])).toContain('0.9.0')
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle])
      note(`Gatekeeper: ${(await sh(`spctl --status; spctl --assess -v ${bundle} 2>&1; true`)).trim().replaceAll('\n', '; ')}`)
    })
    await start()

    await row('N2', 'First start and setup, with the dialog closed one time', async () => {
      expect(await call('app:info')).toMatchObject({ version: '0.9.0', data_folder: DATA })
      await expect(window.getByRole('heading', { name: 'Set up Webstack' })).toBeVisible()
      await window.screenshot({ path: join(out, 'setup.png') })
      if (!mac) return void (await window.getByRole('button', { name: 'Not now' }).click())
      answer = 'cancel'
      await expect(window.locator('[role=switch]:enabled')).toHaveCount(4, { timeout: 60_000 })
      await window.getByRole('switch', { name: 'php and node on the command line' }).click()
      await window.getByRole('button', { name: 'Set up' }).click()
      await expect(window.getByText('You closed the dialog of the system').first()).toBeVisible({ timeout: 90_000 })
      await window.screenshot({ path: join(out, 'setup-closed-dialog.png') })
      note(`${dialogs} dialogs closed. The app says "You closed the dialog of the system".`)
      // The other items continue: the dialog of the certificate also comes, and PHP and nginx download.
      await expect(window.getByRole('button', { name: 'Try again' })).toBeEnabled({ timeout: 300_000 })
      await window.screenshot({ path: join(out, 'setup-closed-dialogs.png') })
      answer = 'accept'
      const before = dialogs
      await window.getByRole('button', { name: 'Try again' }).click()
      const done = window.getByText('Done', { exact: true })
      // The dialog of the certificate takes only the password of the user of the session, which this computer does not give.
      const items = ADMIN ? 3 : 4
      await expect(done).toHaveCount(items, { timeout: 300_000 })
      if (ADMIN) {
        await expect(window.getByRole('button', { name: 'Try again' })).toBeEnabled({ timeout: 60_000 })
        await run('/usr/bin/sudo', ['/usr/bin/security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-p', 'ssl', '-k', SYSTEM_KEYCHAIN, (await ok('trust:status')).ca!.cert_path])
        note('NOT TESTED: the password in the dialog of the certificate. The test closes the dialog, and adds the certificate to the system keychain.')
      }
      await window.screenshot({ path: join(out, 'setup-done.png') })
      note(`${items} items are "Done" after ${dialogs - before} password dialogs.`)
    })
    // Without the setup, all the other rows fail for the same reason.
    if (mac && results.at(-1)!.includes('\nFAIL')) throw new Error('The setup did not end.')
    await row('3', 'State of the helper, the CA and the terminal commands', async () => {
      await expect.poll(() => call('system:status'), { timeout: 30_000 }).toMatchObject({ helper: { installed: true, responding: true, outdated: false }, hosts: { state: 'ok' } })
      const { stores } = await ok('trust:status')
      note(`Stores: ${stores.map((s) => `${s.store} ${s.state}`).join(', ')}`)
      if (!ADMIN) expect(stores.find((s) => s.state === 'trusted')).toBeTruthy()
      note((await sh('sudo launchctl print system/dev.webstack.helper | grep -E "state =|program ="')).trim().replaceAll(/\s+/g, ' '))
      expect(await ok('path:status')).toMatchObject({ state: 'on' })
    }, true)
    await row('N2b', 'Catalog and log', async () => {
      await call('runtimes:check')
      await expect.poll(async () => (await call('runtimes:list')).catalog, { timeout: 60_000 }).toMatchObject({ checking: false, error: null })
      const { packages } = await call('runtimes:list')
      note(packages.map((p) => `${p.id} ${p.lines.map((l) => l.line).join(' ')}`).join('; '))
      expect((await appLog()).split('\n').filter((l) => /\[(error|warn)/.test(l))).toEqual([])
    })
    if (mac && ADMIN) await window.getByRole('button', { name: 'Not now' }).click()
    if (mac && (await window.getByRole('button', { name: 'Close' }).count())) await window.getByRole('button', { name: 'Close' }).first().click().catch(() => undefined)
    await window.keyboard.press('Escape')

    await row('N3', 'About: new version, licence, privacy, licences', async () => {
      await window.getByRole('link', { name: 'Settings' }).click()
      await window.getByRole('link', { name: 'About' }).click()
      await window.getByRole('button', { name: 'Look for a new version' }).click()
      await expect(window.getByText('There is no newer version.').first()).toBeVisible({ timeout: 60_000 })
      await window.screenshot({ path: join(out, 'about.png') })
      expect(await window.getByRole('main').innerText()).not.toContain('Terms of use')
      for (const [button, text] of [['Show the licence of Webstack', 'MIT License'], ['Show the privacy text', 'Webstack has no telemetry'], ['Show the licences', 'Electron']] as const) {
        await window.getByRole('button', { name: button }).click()
        const dialog = window.getByRole('dialog')
        const libraries = dialog.getByRole('tab', { name: 'Libraries of Webstack' })
        if (button === 'Show the licences') await libraries.click()
        await expect(dialog).toContainText(text)
        await window.screenshot({ path: join(out, `about-${button.split(' ').at(-1)}.png`) })
        await window.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
      }
    })

    await row('4,5,6', 'Project shop: PHP, nginx, MySQL, PostgreSQL, Redis, Mailpit', async () => {
      const root = join(WORK, 'shop')
      await mkdir(root, { recursive: true })
      const { id } = await ok('projects:create', { name: 'shop', root, mode: 'php', php_line: '8.5', server: 'nginx' })
      for (const [service, line] of [['mysql', '9.7'], ['postgresql', '19'], ['redis', '1'], ['mailpit', '1']] as [ServiceId, string][]) {
        const { packages } = await call('runtimes:list')
        const pkg = packages.find((p) => p.id === (service === 'redis' ? 'valkey' : service))!
        await ok('services:attach', id, { service, line: pkg.lines.some((l) => l.line === line) ? line : pkg.lines[0]!.line, dedicated: false })
      }
      await ok('projects:prepare', id, [])
      await writeFile(join(root, 'index.php'), await shopPage(id))
      await ok('projects:start', id)
      await isUp(id, 240_000)
      await expect.poll(() => page({ hostnames: ['shop.test'] }, '?add').catch(String), { timeout: 60_000 }).toContain('redis v')
      // The first tries can add rows before all services answer.
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
      if (!mac) return
      expect(await call('router:status')).toMatchObject({ state: 'running', http: 80, https: 443 })
      const block = /# BEGIN Webstack\n([^]*?)# END Webstack/.exec(await readFile('/etc/hosts', 'utf8'))?.[1]
      expect(block).toContain('shop.test')
      note(`Hosts block: ${block!.trim().replaceAll('\n', '; ')}`)
      note(`Ports: ${(await sh('sudo lsof -nP -iTCP:80 -iTCP:443 -sTCP:LISTEN | tail -n +2')).trim().split('\n').map((l) => l.split(/\s+/).filter((_, i) => i < 2 || i === 8).join(' ')).join('; ')}`)
    })
    const url = 'https://shop.test/'
    await row('6 Chrome', 'https://shop.test in Chrome', async () => {
      const browser = await chromium.launch({ channel: 'chrome' })
      try {
        const p = await browser.newPage()
        const answer = await p.goto(url)
        expect(await p.innerText('body')).toContain('mysql 3')
        note(`Chrome ${browser.version()}: ${JSON.stringify(await answer!.securityDetails())}`)
      } finally {
        await browser.close()
      }
    }, true)
    await row('6 Safari', 'https://shop.test in Safari', async () => {
      await sh('sudo safaridriver --enable')
      expect(await webdriver('/usr/bin/safaridriver', ['-p', '4460'], 4460, { browserName: 'safari' }, url, 'safari.png')).toContain('mysql 3')
    }, true)
    await row('6 Firefox', 'https://shop.test in Firefox', async () => {
      const program = (await sh('command -v geckodriver || ls "$GECKOWEBDRIVER/geckodriver"')).trim()
      expect(await webdriver(program, ['--port', '4461'], 4461, { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } }, url, 'firefox.png')).toContain('mysql 3')
    }, true)

    await row('N4', 'Folder with special characters, Apache and nginx', async () => {
      for (const name of ['shop [new] *', 'shop [new] *?']) {
        const root = join(WORK, name)
        await mkdir(root, { recursive: true })
        await writeFile(join(root, 'index.php'), '<?php echo "it works on ", $_SERVER["SERVER_SOFTWARE"];')
        const p = await ok('projects:create', { name: name.endsWith('?') ? 'question' : 'special', root, mode: 'php', php_line: '8.5', server: 'apache' })
        for (const type of ['apache', 'nginx'] as const) {
          if (type === 'nginx') await ok('projects:update', p.id, { server: { type } })
          else {
            await ok('projects:prepare', p.id, [])
            await ok('projects:start', p.id)
          }
          await isUp(p.id)
          const works = await expect.poll(() => page(p).catch(String), { timeout: 30_000 }).toMatch(new RegExp(`^it works on ${type}`, 'i')).then(() => true, () => false)
          note(`"${name}" with ${type}: ${works ? 'works' : `does not work: ${(await page(p).catch(String)).slice(0, 80)}`}`)
          // Known: Apache and a question mark.
          if (!name.endsWith('?')) expect(works).toBe(true)
        }
        await ok('projects:stop', p.id)
      }
    })

    await row('7,29 Vite', 'Vite project, change of a file without a reload', async () => {
      const root = join(WORK, 'front')
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'front', private: true, type: 'module', scripts: { dev: 'vite' }, devDependencies: { vite: '^8.0.0' } }))
      await writeFile(join(root, 'index.html'), '<h1 id="t"></h1><script type="module" src="/main.js"></script>')
      await writeFile(join(root, 'text.js'), 'export default "first"')
      await writeFile(join(root, 'main.js'), 'import text from "./text.js"\nwindow.loads = (window.loads ?? 0) + 1\nconst show = (t) => { document.getElementById("t").textContent = t }\nshow(text)\nimport.meta.hot.accept("./text.js", (m) => show(m.default))')
      const { packages } = await call('runtimes:list')
      const line = packages.find((p) => p.id === 'node')!.lines.find((l) => l.newest && Number(l.line) % 2 === 0)!.line
      const p = await ok('projects:create', {
        name: 'front', root, mode: 'proxy', server: 'nginx', node: { line, pm: 'npm', pm_line: null },
        commands: [{ id: 'install', name: 'install', kind: 'task', cmd: 'npm install' }, { id: 'dev', name: 'dev', kind: 'process', cmd: 'npm run dev', serves_http: {} }],
      })
      await ok('projects:prepare', p.id, ['install'])
      await ok('projects:start', p.id)
      await isUp(p.id)
      const { https } = await call('router:status')
      const browser = await chromium.launch(mac ? { channel: 'chrome' } : { executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP * 127.0.0.1`] })
      try {
        const tab = await browser.newPage({ ignoreHTTPSErrors: !mac })
        await tab.goto(`https://front.test${mac ? '' : `:${https}`}/`)
        await expect(tab.locator('#t')).toHaveText('first')
        await tab.evaluate(() => void ((globalThis as { mark?: boolean }).mark = true))
        await writeFile(join(root, 'text.js'), 'export default "second"')
        await expect(tab.locator('#t')).toHaveText('second', { timeout: 20_000 })
        expect(await tab.evaluate(() => (globalThis as { mark?: boolean }).mark)).toBe(true)
        note(`Node ${line}. The text changed without a reload.`)
      } finally {
        await browser.close()
      }
      await ok('projects:stop', p.id)
    })
    await row('7,29 Laravel', 'composer install and the page of Laravel', async () => {
      const root = join(WORK, 'laravel')
      await sh(`git clone -q --depth 1 https://github.com/laravel/laravel ${JSON.stringify(root)}`, 120_000)
      const p = await ok('projects:create', {
        name: 'laravel', root, mode: 'php', php_line: '8.5', server: 'nginx', web: { document_root: 'public', url_handling: 'front-controller' },
        commands: [
          { id: 'install', name: 'install', kind: 'task', cmd: 'composer install --no-interaction' },
          { id: 'setup', name: 'setup', kind: 'task', cmd: 'php -r "copy(\'.env.example\', \'.env\'); touch(\'database/database.sqlite\');" && php artisan key:generate && php artisan migrate --force' },
        ],
      })
      await ok('projects:prepare', p.id, ['install'])
      await ok('projects:prepare', p.id, ['setup'])
      const s = (await status(p.id))!
      expect(s.commands.map((c) => `${c.id} ${c.exit_code}`)).toEqual(['install 0', 'setup 0'])
      await ok('projects:start', p.id)
      await isUp(p.id)
      await expect.poll(() => page(p).catch(String), { timeout: 60_000 }).toMatch(/<title>\s*Laravel/)
      await ok('projects:stop', p.id)
    })

    await row('Laravel styles', 'The styles of Vite on the https page of Laravel', async () => {
      const root = join(WORK, 'laravel')
      const { packages } = await call('runtimes:list')
      const line = packages.find((p) => p.id === 'node')!.lines.find((l) => l.newest && Number(l.line) % 2 === 0)!.line
      const { commands } = await project('laravel')
      const base = { env: [], cwd: '', autostart: false, restart: { policy: 'never' as const, max_retries: 0 }, stop_timeout_s: 5, serves_http: null }
      await ok('projects:update', 'laravel', {
        node: { line, pm: 'npm', pm_line: null },
        commands: [
          ...commands,
          { ...base, id: 'npm', name: 'npm install', kind: 'task', cmd: 'npm install' },
          { ...base, id: 'vite', name: 'Vite', kind: 'process', cmd: 'npm run dev', autostart: true, serves_http: { port: 21_555, fixed: true, timeout_s: 60, hostname: 'vite.laravel.test' } },
        ],
      })
      await ok('projects:prepare', 'laravel', ['npm'])
      const script = 'return JSON.stringify([...document.querySelectorAll("link[rel=stylesheet]")].map((e) => [e.href, e.sheet ? "loaded" : "not loaded"]))'
      const look = async (what: string): Promise<string[]> => {
        await ok('projects:start', 'laravel')
        await isUp('laravel')
        const found: string[] = []
        if (mac) {
          await expect.poll(() => call('vite-http:list'), { timeout: 20_000 }).toEqual(what === 'usual' ? ['laravel'] : [])
          await window.getByRole('link', { name: 'laravel' }).first().click()
          await expect(window.getByText('Safari does not load the styles')).toHaveCount(what === 'usual' ? 1 : 0)
          await window.screenshot({ path: join(out, `hint-${what}.png`) })
        }
        const url = `https://laravel.test${mac ? '' : `:${(await call('router:status')).https}`}/`
        const browser = await chromium.launch(mac ? { channel: 'chrome' } : { executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP *.test 127.0.0.1'] })
        try {
          const tab = await browser.newPage({ ignoreHTTPSErrors: !mac })
          await tab.goto(url)
          found.push(`Chrome ${await tab.evaluate(`(() => { ${script} })()`)}`)
        } finally {
          await browser.close()
        }
        if (mac) found.push(`Safari ${await webdriver('/usr/bin/safaridriver', ['-p', '4460'], 4460, { browserName: 'safari' }, url, `laravel-${what}.png`, script)}`)
        await ok('projects:stop', 'laravel')
        found.forEach((f) => note(`${what}: ${f}`))
        return found
      }
      const usual = await look('usual')
      const config = join(root, (await readdir(root)).find((n) => n.startsWith('vite.config.'))!)
      const text = await readFile(config, 'utf8')
      await writeFile(config, text.replace(/server: \{/, 'server: { origin: process.env.WEBSTACK_DEV_URL,'))
      const origin = await look('with-origin')
      // Known: Safari does not load the usual address, because it is http.
      for (const f of [...usual.filter((u) => !u.startsWith('Safari')), ...origin]) expect(f).not.toContain('not loaded')
    })

    const open = (path: string): Promise<void> => app.evaluate(({ dialog }, p) => void (dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [p] })), path)
    const save = (path: string): Promise<void> => app.evaluate(({ dialog }, p) => void (dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: p })), path)
    await row('11', 'Custom PHP extension, from a download and without a signature', async () => {
      const builds = join(data, 'builds/php')
      const dir = join(builds, (await readdir(builds)).find((n) => n.startsWith('8.5.'))!)
      const { extensions } = JSON.parse(await readFile(join(dir, 'build.json'), 'utf8')) as { extensions: { name: string; file?: string }[] }
      const name = extensions.find((e) => ['msgpack', 'igbinary'].includes(e.name) && e.file)!.name
      const chosen = (await project('shop')).php!.extensions
      await ok('projects:update', 'shop', { php: { extensions: { ...chosen, [name]: false } } })
      await expect.poll(() => page({ hostnames: ['shop.test'] }, `?ext=${name}`).catch(String), { timeout: 60_000 }).toBe('missing')
      const file = join(WORK, `${name}.so`)
      await sh(`cp ${JSON.stringify(join(dir, extensions.find((e) => e.name === name)!.file!))} ${JSON.stringify(file)}${mac ? ` && xattr -w com.apple.quarantine "0081;00000000;Safari;" ${JSON.stringify(file)}` : ''}`)
      await open(file)
      expect(await ok('extensions:add', 'shop')).toBe(true)
      await expect.poll(() => page({ hostnames: ['shop.test'] }, `?ext=${name}`).catch(String), { timeout: 60_000 }).toBe('loaded')
      const [custom] = (await project('shop')).php!.custom_extensions
      await ok('extensions:remove', 'shop', custom!.id)
      await expect.poll(() => page({ hostnames: ['shop.test'] }, `?ext=${name}`).catch(String), { timeout: 60_000 }).toBe('missing')
      await ok('projects:update', 'shop', { php: { extensions: chosen } })
      await expect.poll(() => page({ hostnames: ['shop.test'] }).catch(String), { timeout: 60_000 }).toBe(ROWS)
      note(`${name}.so with the mark of a download loads, and goes again.`)
      if (!mac) return
      const unsigned = join(WORK, 'unsigned.so')
      await sh(`cp ${JSON.stringify(file)} ${JSON.stringify(unsigned)} && codesign --remove-signature ${JSON.stringify(unsigned)}`)
      await open(unsigned)
      const r = await call('extensions:add', 'shop')
      note(`Without a signature: ${JSON.stringify(r)}`)
      expect(r.ok).toBe(false)
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
    })
    await row('18', 'Config of MySQL', async () => {
      const id = databases[0]!
      const edit = async (text: string): Promise<unknown> => {
        const view = await ok('config:read', id, 'mysql/user.cnf')
        const r = await call('config:save', id, 'mysql/user.cnf', text, view.text)
        await ok('services:restart', id).catch((e: Error) => note(`Restart: ${e.message}`))
        return r
      }
      const { text: before } = await ok('config:read', id, 'mysql/user.cnf')
      const base = /\[mysqld\]/.test(before) ? before : `${before}\n[mysqld]\n`
      await edit(`${base}\nmax_connections = 77\n`)
      await instanceIs(id, 'running')
      const { admin_password: password, port } = await instance(id)
      const client = join(data, 'builds/mysql', (await readdir(join(data, 'builds/mysql')))[0]!, 'bin/mysql')
      expect(await run(client, ['-h127.0.0.1', `-P${port}`, '-uroot', `-p${password}`, '-Ne', 'select @@max_connections'])).toContain('77')
      const states = new Set<string>()
      let look = true
      const looks = (async () => {
        while (look) states.add((await instance(id)).state)
      })()
      note(`Wrong setting: ${JSON.stringify(await edit(`${base}\nnot_a_setting = 5\n`))}`)
      await instanceIs(id, 'failed')
      look = false
      await looks
      const { detail } = await instance(id)
      note(`States: ${[...states].join(', ')}. Text: ${detail}`)
      expect(detail).toContain('not_a_setting')
      await edit(before)
      await instanceIs(id, 'running')
      await expect.poll(() => page({ hostnames: ['shop.test'] }).catch(String), { timeout: 60_000 }).toBe(ROWS)
    })
    await row('24', 'Duplicate settings', async () => {
      const { text } = await ok('config:read', 'shop', 'nginx/server.conf')
      await ok('config:save', 'shop', 'nginx/server.conf', `${text}\nadd_header X-Test yes always;\n`, text)
      const root = join(WORK, 'shop-2')
      const p = await ok('projects:duplicate', 'shop', { name: 'shop 2', root, hostname: 'shop-2.test' })
      await ok('projects:prepare', p.id, [])
      await writeFile(join(root, 'index.php'), await shopPage(p.id))
      await ok('projects:start', p.id)
      await isUp(p.id)
      await expect.poll(() => page(p).catch(String), { timeout: 60_000 }).toMatch(/mysql 0\npostgresql 0/)
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
      for (const { server } of [await project('shop'), p]) expect((await fetch(`http://127.0.0.1:${server.port}/`, { headers: { 'x-forwarded-proto': 'https' } })).headers.get('x-test')).toBe('yes')
      await ok('projects:stop', p.id)
    })
    await row('27', 'Export, import, damaged file, move to a different version', async () => {
      const id = databases[0]!
      const name = (await project('shop')).services.find((s) => s.instance === id)!.account!.databases[0]!
      const file = join(WORK, 'shop.sql.gz')
      await save(file)
      await ok('services:export', id, name)
      const dump = gunzipSync(await readFile(file))
      expect(dump.toString()).toContain('INSERT INTO `t`')
      await ok('services:add-database', 'shop', id, 'copy')
      await open(file)
      await ok('services:import', id, 'copy')
      const { admin_password: password, port } = await instance(id)
      const client = join(data, 'builds/mysql', (await readdir(join(data, 'builds/mysql')))[0]!, 'bin/mysql')
      expect((await run(client, ['-h127.0.0.1', `-P${port}`, '-uroot', `-p${password}`, '-Ne', 'select concat("rows ", count(*)) from copy.t'])).trim()).toContain('rows 3')
      const damaged = join(WORK, 'damaged.sql.gz')
      const whole = gzipSync(dump)
      await writeFile(damaged, whole.subarray(0, whole.length / 2))
      await open(damaged)
      const r = await call('services:import', id, 'copy')
      note(`Damaged file: ${JSON.stringify(r)}`)
      expect(r.ok).toBe(false)
      const p = await project('shop-2')
      await ok('projects:start', p.id)
      await isUp(p.id)
      await page(p, '?add')
      const to = await ok('services:move', p.id, id, { line: '8.4', dedicated: true })
      await writeFile(join(p.root, 'index.php'), await shopPage(p.id))
      await expect.poll(() => page(p).catch(String), { timeout: 60_000 }).toContain('mysql 3')
      note(`Moved to ${to}: ${(await instance(to)).version}`)
      await ok('projects:stop', p.id)
    })
    await row('28', 'Mail', async () => {
      const { web_port } = await instance('mailpit')
      expect(await page({ hostnames: ['shop.test'] }, '?mail')).toBe('sent')
      await expect.poll(async () => ((await (await fetch(`http://127.0.0.1:${web_port}/api/v1/messages`)).json()) as { total: number }).total).toBe(1)
      await ok('services:detach', 'shop', 'mailpit', [])
      await expect.poll(async () => [await page({ hostnames: ['shop.test'] }, '?mail'), (await status('shop'))!.mail_blocked], { timeout: 60_000 }).toEqual(['not sent', true])
      await ok('services:attach', 'shop', { service: 'mailpit', line: '1', dedicated: false })
    })

    const terminal = (command: string): Promise<string> =>
      run('/bin/zsh', ['-lic', command], 90_000, { HOME: homedir(), USER: userInfo().username, SHELL: '/bin/zsh', TERM: 'xterm-256color', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' })
    const versions = async (): Promise<string> => {
      const php = await terminal(`cd ${WORK}/shop && which php && php -v | head -1 && composer -V 2>/dev/null | head -1`)
      const node = await terminal(`cd ${WORK}/front && which node && node -v && npm -v`)
      expect(php).toContain('PHP 8.5.')
      expect(php).toContain('Composer version')
      expect(node).toMatch(/^v\d+/m)
      return `${php}${node}`.trim().replaceAll('\n', '; ')
    }
    await row('30', 'Commands in a new terminal', async () => {
      note(await versions())
      note((await terminal(`cd ${WORK}/shop && webstack stop`)).trim())
      await expect.poll(async () => (await status('shop'))!.state, { timeout: 60_000 }).toBe('stopped')
      note((await terminal(`cd ${WORK}/shop && webstack start`)).trim())
      await isUp('shop')
    }, true)
    await row('31', 'Git', async () => {
      const root = join(WORK, 'cloned')
      await ok('git:clone', { url: 'https://github.com/webstackapp/webstack-binaries.git', branch: null, root })
      const p = await ok('projects:create', { name: 'cloned', root, mode: 'static' })
      const state = async () => (await call('git:view')).states.find((s) => (s as { project?: string }).project === p.id)
      const ends = (): Promise<void> => expect.poll(async () => JSON.stringify(await state()), { timeout: 60_000 }).not.toContain('"state":"running"')
      await expect.poll(state, { timeout: 30_000 }).toBeTruthy()
      await ok('git:run', p.id, 'pull')
      await ends()
      note(`Pull: ${JSON.stringify(await state()).slice(-300)}`)
      await sh(`git -C ${root} remote set-url origin https://nothing.invalid/x.git`)
      const r = await call('git:run', p.id, 'pull')
      await pause(500)
      await ends()
      const text = JSON.stringify([r, await state()])
      note(`Public repository. Pull from an address that does not exist: ${text.slice(-500)}`)
      expect(text).toMatch(/Could not resolve host|nothing\.invalid.*"state":"failed"/)
    })
    await row('16', 'Checks and diagnostics', async () => {
      const servers = join(data, 'builds/nginx')
      const nginx = join(servers, (await readdir(servers))[0]!)
      const exe = (await sh(`find ${JSON.stringify(nginx)} -type f -name nginx -perm -100 | head -1`)).trim()
      const conf = join(WORK, 'left.conf')
      await writeFile(conf, `daemon off; pid ${WORK}/left.pid; error_log ${WORK}/left.log; events {} http { access_log off; ${['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map((t) => `${t}_temp_path ${WORK}/tmp-${t};`).join(' ')} server { listen 127.0.0.1:8999; } }`)
      const left = spawn(exe, ['-p', WORK, '-e', join(WORK, 'left.log'), '-c', conf], { stdio: 'ignore' })
      await pause(1500)
      const checks = await call('system:checks')
      note(JSON.stringify(checks).slice(0, 900))
      expect(checks.git).toBeTruthy()
      expect(checks.leftovers?.length).toBeGreaterThan(0)
      await ok('system:stop-leftovers')
      await expect.poll(() => left.exitCode ?? left.signalCode, { timeout: 20_000 }).not.toBeNull()
      expect((await call('system:checks')).leftovers).toEqual([])
      expect((await status('shop'))!.state).toBe('running')
      const file = join(WORK, 'diagnostics.zip')
      await save(file)
      await call('diagnostics:prepare')
      await ok('diagnostics:save')
      const text = await sh(`unzip -p ${JSON.stringify(file)}`)
      const { password } = (await project('shop')).services.find((s) => s.account)!.account!
      const found = { 'home folder': homedir(), 'computer name': hostname().replace(/\.local$/, ''), password }
      for (const [what, value] of Object.entries(found)) expect(text.includes(value), `the archive has the ${what}`).toBe(false)
      expect(new RegExp(`\\b${userInfo().username}\\b`).test(text), 'the archive has the user name').toBe(false)
    })
    await row('17', 'Busy port of a service, and PHP that ends again and again', async () => {
      const id = databases[0]!
      await ok('projects:stop', 'shop')
      await instanceIs(id, 'stopped')
      const { port } = await instance(id)
      const other = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { stdio: 'ignore' })
      await pause(2000)
      const r = await call('projects:start', 'shop')
      await pause(5000)
      const text = JSON.stringify([r, (await status('shop'))!.problem, (await instance(id)).detail])
      note(`Busy port: ${text}`)
      expect(text.toLowerCase()).toContain('python')
      other.kill()
      await pause(1000)
      await call('projects:stop', 'shop')
      await ok('projects:start', 'shop')
      await isUp('shop')
      const php = async () => (await status('shop'))!.parts.find((x) => /php/i.test(x.name))
      const kill = (): Promise<string> => sh('pkill -KILL -f "ph[p]-fpm.*projects/shop/fpm.conf" || true')
      for (let i = 0; i < 25 && !(await php())?.ended; i++) {
        await kill()
        await pause(1500)
      }
      note(`PHP: ${JSON.stringify(await php())}`)
      expect((await php())?.ended).toBe(true)
      await ok('projects:restart', 'shop')
      await isUp('shop')
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
    })

    const size = (): Promise<{ x: number; y: number; width: number; height: number; full: boolean }> =>
      app.evaluate(({ BrowserWindow, screen }) => {
        const w = BrowserWindow.getAllWindows()[0]!
        const b = w.getBounds()
        const a = screen.getDisplayMatching(b).workArea
        return { ...b, full: b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height }
      })
    await row('8, 21', 'Quit with a project that runs; size and position of the window', async () => {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 60, y: 80, width: 940, height: 610 }))
      await pause(1500)
      const before = await allShutdowns()
      await quit()
      await expect.poll(processes, { timeout: 30_000 }).toEqual([])
      expect(await allShutdowns()).toEqual(before.map((n) => n + 1))
      note('No process stays, and each database log has a complete shutdown.')
      await start()
      expect(await size()).toMatchObject({ x: 60, y: 80, width: 940, height: 610 })
      await quit()
      const file = join(data, 'run/window.json')
      const saved = JSON.parse(await readFile(file, 'utf8')) as object
      await writeFile(file, JSON.stringify({ ...saved, position: { x: 9000, y: 9000 } }))
      await start()
      const b = await size()
      note(`After the position 9000, 9000: ${JSON.stringify(b)}`)
      expect(b.full).toBe(true)
    })
    await row('30b', 'Commands in a terminal without the app', async () => {
      await quit()
      note(await versions())
      await start()
    }, true)
    await row('22', 'Start without a network', async () => {
      await quit()
      const proxy = 'http://127.0.0.1:9'
      await start({ HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, ALL_PROXY: proxy })
      await pause(5000)
      expect(await window.getByRole('alert').allInnerTexts()).toEqual([])
      await ok('projects:start', 'shop')
      await isUp('shop')
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
      await quit()
      await start()
    })
    await row('9', 'Kill the app', async () => {
      if ((await status('shop'))!.state !== 'running') await ok('projects:start', 'shop')
      await isUp('shop')
      const before = await allShutdowns()
      app.process().kill('SIGKILL')
      await expect.poll(processes, { timeout: 40_000 }).toEqual([])
      expect(await allShutdowns()).toEqual(before.map((n) => n + 1))
      await start()
      expect((await call('system:checks')).leftovers).toEqual([])
      await ok('projects:start', 'shop')
      await isUp('shop')
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
    })
    await row('5', 'A different program has port 80', async () => {
      await quit()
      const other = spawn('sudo', ['python3', '-m', 'http.server', '80', '--bind', '127.0.0.1'], { stdio: 'ignore' })
      try {
        await pause(2000)
        await start()
        await ok('projects:start', 'shop')
        await isUp('shop')
        await expect.poll(async () => (await call('router:status')).state, { timeout: 60_000 }).toBe('failed')
        const router = await call('router:status')
        note(JSON.stringify(router))
        expect(JSON.stringify(router).toLowerCase()).toContain('python')
        await window.screenshot({ path: join(out, 'port-80.png') })
      } finally {
        await sh('sudo pkill -f "http.server [8]0"').catch(() => undefined)
        other.kill()
      }
      await pause(1000)
      await call('router:restart')
      await expect.poll(() => call('router:status'), { timeout: 60_000 }).toMatchObject({ state: 'running', http: 80, https: 443 })
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
    }, true)
    await row('12', 'Close the window, and open it with a new start', async () => {
      const windows = (): Promise<number> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
      await expect.poll(windows).toBe(0)
      await expect.poll(() => app.evaluate(({ app }) => app.dock!.isVisible())).toBe(false)
      await pause(2000)
      await run('/usr/sbin/screencapture', ['-x', join(out, 'window-closed.png')])
      expect(await page({ hostnames: ['shop.test'] })).toBe(ROWS)
      const opened = app.waitForEvent('window')
      await sh('open -a /Applications/Webstack.app')
      window = await opened
      await expect.poll(() => app.evaluate(({ app }) => app.dock!.isVisible())).toBe(true)
      expect((await sh('ps -axo command= | grep -c "^/Applications/Webstack.app/Contents/MacOS/Webstack"')).trim()).toBe('1')
      note('The Dock icon goes with the window, the project continues, and "open" shows the window again.')
      await window.waitForLoadState()
      await pause(3000)
      await run('/usr/sbin/screencapture', ['-x', join(out, 'window-again.png')])
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))).toEqual([true])
    }, true)

    await row('25', 'Move of the data folder to a different disk and back', async () => {
      const file = join(PROFILE, 'data-folder.json')
      const target = '/Volumes/WSDISK/Webstack'
      await sh(`hdiutil create -size 12g -type SPARSE -fs APFS -volname WSDISK ${WORK}/wsdisk && hdiutil attach -owners on ${WORK}/wsdisk.sparseimage`, 120_000)
      for (const to of [target, DATA]) {
        const from = data
        if ((await status('shop'))!.state !== 'running') await ok('projects:start', 'shop')
        await isUp('shop')
        note(`Plan: ${JSON.stringify(await ok('data-folder:check-move', to))}`)
        const closed = app.waitForEvent('close', { timeout: 120_000 })
        await call('data-folder:move', to).catch(() => undefined)
        await closed
        // The app starts again by itself, outside this test.
        await expect
          .poll(async () => ({ ...(JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as object), log: existsSync(join(to, 'logs/app/app.log')) }), { timeout: 240_000, intervals: [2000] })
          .not.toHaveProperty('move')
        data = to
        // A move stops the projects.
        await expect.poll(() => terminal(`cd ${WORK}/shop && webstack start`).catch(String), { timeout: 60_000, intervals: [3000] }).toContain('shop: running')
        await expect.poll(() => page({ hostnames: ['shop.test'] }).catch(String), { timeout: 180_000, intervals: [2000] }).toBe(ROWS)
        await expect.poll(async () => (to === DATA ? existsSync(from) : existsSync(join(from, 'builds'))), { timeout: 60_000 }).toBe(false)
        note(`data-folder.json: ${(await readFile(file, 'utf8').catch(() => 'none')).trim()}. Left in the old folder: ${(await readdir(from).catch(() => [])).join(', ')}`)
        const php = await terminal(`cd ${WORK}/shop && which php && php -v | head -1`)
        expect(php).toContain(`${to}/`)
        note(`Terminal: ${php.trim().replaceAll('\n', '; ')}`)
        await sh('pkill -TERM -f "Webstack.app/Contents/MacOS/Webstac[k]"')
        await expect.poll(processes, { timeout: 60_000 }).toEqual([])
        await start()
      }
    }, true)
    if (data !== DATA) data = (JSON.parse(await readFile(join(PROFILE, 'data-folder.json'), 'utf8').catch(() => '{}')) as { path?: string }).path ?? DATA

    await row('32', 'CPU time with no project', async () => {
      await call('projects:stop-all')
      await pause(15_000)
      const cpu = async (): Promise<number> => {
        const lines = (await sh('ps -axo time=,command=')).split('\n').filter((l) => /Webstack\.app\/|dev\.webstack\.helper|linux-unpacked\//.test(l) || l.includes(data))
        return lines.reduce((sum, l) => sum + l.trim().split(' ')[0]!.split(/[:-]/).reduce((s, n) => s * 60 + Number(n), 0), 0)
      }
      const before = await cpu()
      const seconds = 180
      await pause(seconds * 1000)
      const used = (await cpu()) - before
      note(`${used.toFixed(2)} s CPU time in ${seconds} s = ${((used / seconds) * 100).toFixed(2)} % of one core. The test program was connected.`)
      expect(used / seconds).toBeLessThan(0.01)
    })
    await row('14', 'Start at login: setting', async () => {
      await ok('login-item:set', true)
      expect(await call('login-item:get')).toBe(true)
      note((await sh('sudo sfltool dumpbtm 2>/dev/null | grep -i -B2 -A6 "name: *webstack" | head -30')).trim().replaceAll(/\s+/g, ' ').slice(0, 500))
      await ok('login-item:set', false)
      expect(await call('login-item:get')).toBe(false)
    }, true)
    await row('10', 'Remove all system changes, then the app and its data', async () => {
      const before = dialogs
      await window.getByRole('link', { name: /^System/ }).click()
      await window.getByRole('button', { name: 'Remove all system changes' }).click()
      await window.screenshot({ path: join(out, 'remove-all.png') })
      await window.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
      await expect.poll(() => call('system:status'), { timeout: 120_000 }).toMatchObject({ helper: { installed: false } })
      await expect.poll(async () => (await ok('trust:status')).stores.filter((s) => s.state === 'trusted'), { timeout: 60_000 }).toEqual([])
      note(`${dialogs - before} password dialogs.`)
      if (ADMIN) await sh(`sudo security remove-trusted-cert -d ${JSON.stringify((await ok('trust:status')).ca!.cert_path)}; sudo security delete-certificate -c "Webstack Local CA" ${SYSTEM_KEYCHAIN}`)
      await quit()
      await expect.poll(processes, { timeout: 30_000 }).toEqual([])
      expect(await readFile('/etc/hosts', 'utf8')).toBe(hostsBefore)
      const left = await sh(`ls /Library/PrivilegedHelperTools /Library/LaunchDaemons /var/run | grep -i dev.webstack; security find-certificate -a -c "Webstack Local CA" | grep labl; security dump-trust-settings 2>&1 | grep -i webstack; grep -il webstack ~/.zshrc ~/.zprofile ~/.zshenv ~/.bash_profile 2>/dev/null; true`)
      expect(left.trim()).toBe('')
      await sh('rm -rf /Applications/Webstack.app')
      await rm(DATA, { recursive: true, force: true })
      note('Hosts file as before. No helper, certificate, trust setting, process or line in the shell files.')
    }, true)
  } finally {
    watching = false
    await watcher
    await sh(`mkdir -p ${JSON.stringify(join(out, 'logs'))}; cp -R ${JSON.stringify(join(data, 'logs'))}/. ${JSON.stringify(join(out, 'logs'))}/ 2>/dev/null; true`)
    await Promise.race([app?.close().catch(() => undefined), pause(60_000)])
    await sh('pkill -KILL -f "Webstack.app/Contents/MacOS/Webstac[k]"').catch(() => undefined)
  }
  expect(results.filter((r) => r.includes('\nFAIL'))).toEqual([])
})
