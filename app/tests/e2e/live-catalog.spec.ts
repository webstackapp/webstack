// Installs builds from the published catalog and runs projects with them.
// It downloads about 700 MB, so it runs only with LIVE_CATALOG=true.
// LIVE_CATALOG_KEEP=<folder> keeps the builds for services-real.test.ts.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'
import type { IpcChannel, IpcInvokeMap } from '@shared/ipc'
import type { NewProject, Project } from '@shared/project'
import { connection, isDatabase, serviceOf, type InstanceView } from '@shared/service'
import { launch } from './launch'

test.skip(process.env.LIVE_CATALOG !== 'true', 'only with LIVE_CATALOG=true')

const PAGE = `<?php
$key = openssl_pkey_new();
echo PHP_VERSION, $key ? ' key ' : openssl_error_string(), $_SERVER['HTTPS'] ?? 'off', ' ', $_SERVER['SERVER_SOFTWARE'];`

async function logs(dir: string): Promise<string> {
  const names = (await readdir(dir, { recursive: true })).filter((n) => n.endsWith('.log'))
  const texts = names.map(async (n) => `== ${n}\n${(await readFile(join(dir, n), 'utf8')).slice(-3000)}`)
  return (await Promise.all(texts)).join('\n')
}

const caller =
  (window: Page) =>
  <C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<IpcInvokeMap[C]['result']> =>
    window.evaluate(
      ([c, a]) =>
        (globalThis as unknown as { webstack: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).webstack.invoke(c, ...a),
      [channel, args as unknown[]] as const,
    ) as Promise<IpcInvokeMap[C]['result']>

test('installs from the published catalog and runs PHP on each web server', async () => {
  test.setTimeout(600_000)
  const { app, window, dir, close } = await launch({}, { online: true })
  const call = caller(window)

  try {
    await call('runtimes:check')
    await expect.poll(async () => (await call('runtimes:list')).catalog, { timeout: 60_000 }).toMatchObject({ checking: false, error: null })
    const view = await call('runtimes:list')
    const lines = (id: string) => (view.packages.find((p) => p.id === id)?.lines ?? []).filter((l) => l.newest)
    // A build that needs a missing system dependency is not tested: its installer asks for an administrator.
    const ready = (id: string) => lines(id).filter((l) => l.needs.length === 0)
    for (const p of view.packages) for (const l of lines(p.id)) if (l.needs.length) console.log(`not tested: ${p.id} ${l.line} needs ${l.needs.join(', ')}`)

    const php = [...new Set([ready('php')[0], ready('php').at(-1)])].filter((l) => l !== undefined)
    const servers = (['nginx', 'apache'] as const).filter((s) => ready(s).length > 0)
    expect(php).toHaveLength(2)
    expect(servers).toContain('nginx')

    const install = [['caddy', ready('caddy')[0]!], ...servers.map((s) => [s, ready(s)[0]!] as const), ...php.map((l) => ['php', l] as const)] as const
    for (const [id, l] of install) expect(await call('runtimes:install', id, l.line)).toMatchObject({ ok: true })
    await expect
      .poll(async () => (await call('downloads:list')).map((d) => `${d.package} ${d.line} ${d.state === 'failed' ? JSON.stringify(d) : d.state}`).filter((s) => !/ (waiting|running)$/.test(s)), {
        timeout: 400_000,
      })
      .toHaveLength(install.length)
    expect((await call('downloads:list')).filter((d) => d.state === 'failed')).toEqual([])

    for (const server of servers) {
      // The router also starts again after it ran.
      if (server === 'apache') await call('router:restart')
      for (const l of php) {
        const name = `${server} ${l.line.replace('.', '')}`
        const root = join(dir, name)
        await mkdir(root)
        await writeFile(join(root, 'index.php'), PAGE)
        const created = await call('projects:create', { name, root, mode: 'php', php_line: l.line, server } satisfies NewProject)
        if (!created.ok) throw new Error(JSON.stringify(created))
        const { id, hostnames } = created.value
        expect(await call('projects:start', id)).toMatchObject({ ok: true })
        await expect
          .poll(async () => ({ project: (await call('projects:statuses')).find((s) => s.id === id), router: await call('router:status') }), { timeout: 60_000 })
          .toMatchObject({ project: { state: 'running' }, router: { state: 'running' } })
        const { https } = await call('router:status')
        const host = `${hostnames[0]}:${https}`
        // The test does not install the CA of the app, so curl does not check the certificate.
        const get = async () =>
          (await promisify(execFile)('curl', ['-sk', '--noproxy', '*', '--resolve', `${host}:127.0.0.1`, `https://${host}/`])).stdout
        // The version can have a suffix of the distribution.
        await expect.poll(get, { timeout: 30_000 }).toMatch(new RegExp(`^${l.newest!.version.replaceAll('.', '\\.')}\\S* key on ${server}`, 'i'))
        console.log(`${process.platform}: PHP ${l.newest!.version} on ${server} ${ready(server)[0]!.newest!.version}`)
      }
    }

    // Changes the server of a running project in the two directions (WEB-24).
    const project = (await call('projects:list')).projects.at(-1)!.project
    for (const type of servers.length === 2 ? [...servers.filter((s) => s !== project.server.type), project.server.type] : []) {
      expect(await call('projects:update', project.id, { server: { type } })).toMatchObject({ ok: true })
      const status = async () => (await call('projects:statuses')).find((s) => s.id === project.id)
      await expect.poll(status, { timeout: 60_000 }).toMatchObject({ state: 'running', problem: null, parts: expect.arrayContaining([expect.objectContaining({ id: `project:${project.id}/${type}`, ok: true })]) as unknown })
      expect((await fetch(`http://127.0.0.1:${project.server.port}/`)).status).toBeLessThan(500)
      console.log(`${process.platform}: running project changed to ${type}`)
    }
    // A file of the build itself is a correct custom extension, if it is off in the list (PHP-12).
    const { php: used, id } = project
    // For macOS, redis has a library next to it in the build, so a copy of redis does not load.
    const alone = process.platform === 'darwin' ? 'msgpack' : null
    if (alone) expect(await call('projects:update', id, { php: { extensions: { [alone]: false } } })).toMatchObject({ ok: true })
    const off = (await call('projects:extensions', id))!.find((e) => !e.on && (alone ? e.name === alone : e.name !== 'xdebug'))!
    const buildDir = join(dir, 'data/builds/php', (await readdir(join(dir, 'data/builds/php'))).find((n) => n.startsWith(`${used!.line}.`))!)
    const { extensions } = JSON.parse(await readFile(join(buildDir, 'build.json'), 'utf8')) as { extensions: { name: string; file: string }[] }
    const file = join(buildDir, extensions.find((e) => e.name === off.name)!.file)
    await app.evaluate(({ dialog }, filePaths) => void (dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths })), [file])
    await writeFile(join(project.root, 'index.php'), `<?php echo extension_loaded('${off.name}') ? 'loaded' : 'missing';`)
    const answer = async () => (await fetch(`http://127.0.0.1:${project.server.port}/`, { headers: { host: project.hostnames[0]!, 'x-forwarded-proto': 'https' } })).text()
    expect(await call('extensions:add', id)).toEqual({ ok: true, value: true })
    await expect.poll(answer, { timeout: 60_000 }).toBe('loaded')
    expect(await call('extensions:add', id)).toMatchObject({ ok: true })
    const [custom] = (await call('projects:list')).projects.find((p) => p.project.id === id)!.project.php!.custom_extensions
    expect(await call('extensions:remove', id, custom!.id)).toMatchObject({ ok: true })
    await expect.poll(answer, { timeout: 60_000 }).toBe('missing')
    await expect.poll(() => readdir(join(dir, 'data/config/projects', id, 'extensions')), { timeout: 30_000 }).toEqual([])
    console.log(`${process.platform}: custom extension ${off.name} added and removed`)
    await call('projects:stop-all')
  } catch (e) {
    // The logs are gone after the test.
    const status = JSON.stringify([await call('projects:statuses'), await call('router:status')])
    throw new Error(`${(e as Error).message}\n${status}\n${await logs(join(dir, 'data', 'logs'))}`, { cause: e })
  } finally {
    await close()
  }
})

test('installs Node and the package managers from the published catalog and runs Vite (PRJ-15, PROC-10)', async () => {
  test.setTimeout(600_000)
  const { window, dir, close } = await launch({}, { online: true })
  const call = caller(window)
  try {
    await call('runtimes:check')
    await expect.poll(async () => (await call('runtimes:list')).catalog, { timeout: 60_000 }).toMatchObject({ checking: false, error: null })
    const { packages } = await call('runtimes:list')
    const line = (id: string) => packages.find((p) => p.id === id)?.lines.find((l) => l.newest && l.needs.length === 0 && (id !== 'node' || Number(l.line) % 2 === 0))
    const node = line('node')!
    for (const pm of ['npm', 'pnpm', 'yarn', 'bun'] as const) {
      if (pm !== 'npm' && !line(pm)) {
        console.log(`${process.platform}: ${pm} is not in the catalog`)
        continue
      }
      const root = join(dir, pm)
      await mkdir(root)
      // Yarn 4 uses no node_modules folder without this file.
      await writeFile(join(root, '.yarnrc.yml'), 'nodeLinker: node-modules\n')
      // Vite 7 has a package with an install script, which pnpm blocks.
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: pm, private: true, scripts: { dev: 'vite' }, devDependencies: { vite: pm === 'pnpm' ? '^7.0.0' : '^8.0.0' } }))
      await writeFile(join(root, 'index.html'), `<h1>Vite with ${pm}</h1>`)
      const created = await call('projects:create', {
        name: pm, root, mode: 'proxy', server: 'nginx', node: { line: node.line, pm, pm_line: null },
        commands: [
          { id: 'install', name: 'install', kind: 'task', cmd: `${pm} install` },
          { id: 'dev', name: 'dev', kind: 'process', cmd: `${pm} run dev`, serves_http: {} },
        ],
      })
      if (!created.ok) throw new Error(JSON.stringify(created))
      const { id, hostnames } = created.value
      expect(await call('projects:prepare', id, ['install'])).toMatchObject({ ok: true })
      const install = async () => (await call('projects:statuses')).find((s) => s.id === id)!.commands.find((c) => c.id === 'install')
      if (pm === 'pnpm') {
        expect(await install()).toMatchObject({ state: 'failed', blocked: ['esbuild'] })
        expect(await call('commands:allow-builds', id, 'install')).toMatchObject({ ok: true })
        await expect.poll(async () => (await install())!.state, { timeout: 60_000 }).not.toMatch(/ing$/)
      }
      expect(await install()).toMatchObject({ state: 'stopped', exit_code: 0 })
      expect(await call('projects:start', id)).toMatchObject({ ok: true })
      await expect.poll(async () => (await call('projects:statuses')).find((s) => s.id === id), { timeout: 90_000 }).toMatchObject({ state: 'running', problem: null })
      await expect.poll(async () => (await call('router:status')).state, { timeout: 60_000 }).toBe('running')
      const { https } = await call('router:status')
      const host = `${hostnames[0]}:${https}`
      const get = async () => (await promisify(execFile)('curl', ['-sk', '--noproxy', '*', '--resolve', `${host}:127.0.0.1`, `https://${host}/`])).stdout
      await expect.poll(get, { timeout: 30_000 }).toMatch(new RegExp(`/@vite/client.*Vite with ${pm}`, 's'))
      console.log(`${process.platform}: Vite with ${pm} ${line(pm)?.newest?.version ?? ''} on Node ${node.newest!.version}`)
      await call('projects:stop', id)
    }
  } catch (e) {
    const status = JSON.stringify([await call('projects:statuses'), await call('router:status'), await call('downloads:list')])
    throw new Error(`${(e as Error).message}\n${status}\n${await logs(join(dir, 'data', 'logs'))}`, { cause: e })
  } finally {
    await close()
  }
})

/** Connects to all services of the project, writes to them, and sends a mail. */
const servicesPage = (instances: InstanceView[], project: Project): string => {
  const checks = project.services.flatMap(({ instance: id, account }) => {
    const i = instances.find((x) => x.id === id)!
    const c = connection(i, account)
    if (i.service === 'redis') return [`$r = new Redis(); $r->connect('${c.host}', ${c.port}); if ($add) $r->set('k', 'v'); echo "redis ", $r->get('k'), "\n";`]
    if (!isDatabase(i.service)) return []
    const driver = i.service === 'postgresql' ? 'pgsql' : 'mysql'
    return [
      `$db = new PDO('${driver}:host=${c.host};port=${c.port};dbname=${c.database}', '${c.user}', '${c.password}', [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
if ($add) { $db->exec('CREATE TABLE IF NOT EXISTS t (n int)'); $db->exec('INSERT INTO t VALUES (1)'); }
echo "${id} ", $db->query($add ? 'SELECT min(n) FROM t' : 'SELECT count(*) FROM t')->fetchColumn(), "\n";`,
    ]
  })
  // With "?rows", it only reads, and tells the number of rows.
  return `<?php\n$add = !isset($_GET['rows']);\n${checks.join('\n')}\nif ($add) echo mail('to@example.com', 'Hello from ${project.id}', "It works.\\n", 'From: from@example.com') ? 'sent' : 'not sent';`
}

test('installs the services from the published catalog and uses them from PHP (SVC-20, SVC-33, SVC-41, SVC-50)', async () => {
  test.setTimeout(1_200_000)
  // Without WEBSTACK_DATA, the data folder can move.
  const run = await launch({ WEBSTACK_DATA: '' }, { online: true })
  const { dir } = run
  let data = join(dir, 'data')
  // Builds that are not published yet. The app reads the folder at its start.
  const local = process.env.LIVE_CATALOG_BUILDS
  if (local) {
    await cp(local, join(data, 'builds'), { recursive: true, verbatimSymlinks: true })
    await run.restart()
  }
  // The window changes when the app starts again.
  const call: ReturnType<typeof caller> = (channel, ...args) => caller(run.window)(channel, ...args)
  const isUp = (id: string): Promise<void> =>
    expect
      .poll(async () => ({ project: (await call('projects:statuses')).find((s) => s.id === id), router: await call('router:status') }), { timeout: 120_000 })
      .toMatchObject({ project: { state: 'running' }, router: { state: 'running' } })
  const answer = async (project: Project, path = ''): Promise<string[]> => {
    const host = `${project.hostnames[0]}:${(await call('router:status')).https}`
    const { stdout } = await promisify(execFile)('curl', ['-sk', '--noproxy', '*', '--resolve', `${host}:127.0.0.1`, `https://${host}/${path}`])
    return stdout.split('\n')
  }
  try {
    await call('runtimes:check')
    await expect.poll(async () => (await call('runtimes:list')).catalog, { timeout: 60_000 }).toMatchObject({ checking: false, error: null })
    const { packages } = await call('runtimes:list')
    const lines = (id: string) => (packages.find((p) => p.id === id)?.lines ?? []).filter((l) => l.installed ?? (l.newest && !l.needs.length))
    const php = [...new Set([lines('php')[0]!, lines('php').at(-1)!])]
    for (const [n, { line: php_line }] of php.entries()) {
      const name = `php ${php_line.replace('.', '')}`
      const root = join(dir, name)
      await mkdir(root)
      const created = await call('projects:create', { name, root, mode: 'php', php_line, server: 'nginx' })
      if (!created.ok) throw new Error(JSON.stringify(created))
      const { id } = created.value
      for (const p of packages) {
        const service = serviceOf(p.id)
        // The first project uses all versions, and the old PHP version uses those that it can log in to.
        for (const { line } of service ? lines(p.id).filter((l) => n === 0 || !(service === 'mysql' && Number(l.line) >= 9)) : []) {
          expect(await call('services:attach', id, { service: service!, line, dedicated: false }), `${p.id} ${line}`).toMatchObject({ ok: true })
        }
      }
      expect(await call('projects:prepare', id, [])).toMatchObject({ ok: true })
      const view = await call('services:list')
      const project = (await call('projects:list')).projects.find((p) => p.project.id === id)!.project
      expect(project.services.length).toBeGreaterThan(3)
      await writeFile(join(root, 'index.php'), servicesPage(view.instances, project))
      expect(await call('projects:start', id)).toMatchObject({ ok: true })
      await isUp(id)
      const page = (): Promise<string[]> => answer(project)
      const wanted = (p: Project): string[] => [
        ...p.services.flatMap(({ instance }) => (instance === 'mailpit' ? [] : [instance === 'redis-shared' ? 'redis v' : `${instance} 1`])), 'sent',
      ]
      const mailpit = view.instances.find((i) => i.service === 'mailpit')!
      const inbox = async (): Promise<{ total: number }> => (await fetch(`http://127.0.0.1:${mailpit.web_port}/api/v1/messages?limit=1`)).json() as Promise<{ total: number }>
      const { total } = await inbox()
      expect(await page()).toEqual(wanted(project))
      await expect.poll(inbox).toMatchObject({ total: total + 1, messages: [{ Subject: `Hello from ${id}`, From: { Address: 'from@example.com' } }] })
      console.log(`${process.platform}: PHP ${php_line} uses ${project.services.map((s) => s.instance).join(', ')}`)

      // A database moves while the project runs.
      const { instance } = project.services.find((s) => s.account)!
      const { line } = view.instances.find((i) => i.id === instance)!
      expect(await call('services:move', id, instance, { line, dedicated: true })).toMatchObject({ ok: true })
      const moved = (await call('projects:list')).projects.find((p) => p.project.id === id)!.project
      expect(moved.services).not.toEqual(project.services)
      await writeFile(join(root, 'index.php'), servicesPage((await call('services:list')).instances, moved))
      expect((await page()).slice(0, -1)).toEqual(wanted(moved).slice(0, -1))

      // Without Mailpit, the mail does not leave this computer.
      const blocked = async (): Promise<unknown> => (await call('projects:statuses')).find((s) => s.id === id)!.mail_blocked
      expect(await blocked()).toBe(false)
      expect(await call('services:detach', id, 'mailpit', [])).toMatchObject({ ok: true })
      // The first mail can still go to Mailpit, which stops.
      await expect.poll(async () => [(await page()).at(-1), await blocked()], { timeout: 30_000 }).toEqual(['not sent', true])
      expect(await call('services:attach', id, { service: 'mailpit', line: '1', dedicated: false })).toMatchObject({ ok: true })
      expect(await blocked()).toBe(false)

      await call('projects:stop', id)
      await expect.poll(async () => (await call('services:list')).instances.filter((i) => i.state !== 'stopped').map((i) => `${i.id} ${i.state} ${i.detail}`), { timeout: 60_000 }).toEqual([])
      expect((await call('services:list')).instances.filter((i) => i.detail).map((i) => `${i.id}: ${i.detail}`)).toEqual([])
    }

    // The app ends after its servers.
    const { project } = (await call('projects:list')).projects[0]!
    const { id } = project
    const used = (await call('services:list')).instances.filter((i) => isDatabase(i.service) && i.projects.includes(id))
    expect(used.length).toBeGreaterThan(3)
    const stops = (): Promise<number[]> =>
      Promise.all(used.map(async (i) => (await readFile(join(data, 'logs', 'instances', i.id, 'server.log'), 'utf8')).match(/shutdown complete\b|database system is shut down/gi)?.length ?? 0))
    const before = await stops()
    expect(await call('projects:start', id)).toMatchObject({ ok: true })
    await isUp(id)
    const rows = await answer(project, '?rows')
    for (const i of used) expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^${i.id} [1-9]`)))
    await run.quit()
    expect(await stops(), used.map((i) => i.id).join(' ')).toEqual(before.map((n) => n + 1))
    // A stop program would also work here, but not while Windows shuts down.
    expect(await readFile(join(data, 'logs', 'app', 'app.log'), 'utf8')).not.toContain('no direct stop')
    console.log(`${process.platform}: ${used.length} databases stopped completely when the app closed`)

    // All data moves with the data folder. data-move.spec.ts tests the window.
    const [old, target] = [data, join(dir, 'other disk')]
    await mkdir(target)
    await writeFile(join(target, '.webstack-move'), '')
    await writeFile(join(dir, 'profile/data-folder.json'), JSON.stringify({ schema: 1, path: old, move: { to: target, commands: false } }))
    await run.restart()
    const main = (): Page | undefined => run.app.windows().find((w) => !w.isClosed() && w.url().includes('index.html'))
    await expect.poll(() => !!main(), { timeout: 180_000 }).toBe(true)
    run.window = main()!
    data = target
    expect(await call('projects:start', id)).toMatchObject({ ok: true })
    await isUp(id)
    expect(await answer(project, '?rows')).toEqual(rows)
    await expect.poll(() => existsSync(old), { timeout: 60_000 }).toBe(false)
    console.log(`${process.platform}: ${used.length} databases have the same rows after a move of the data folder`)

    // The project goes away, and its databases go to files (PRJ-52).
    const { window } = run
    await run.app.evaluate(({ dialog }, folder) => {
      let n = 0
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: `${folder}/export-${n++}.sql.gz` })
    }, dir)
    await window.getByRole('list', { name: 'Projects' }).getByRole('link', { name: project.name }).click()
    await window.getByRole('button', { name: 'More actions', exact: true }).first().click()
    await window.getByRole('menuitem', { name: 'Remove from Webstack' }).click()
    const question = window.getByRole('dialog', { name: `Remove "${project.name}" from Webstack?` })
    const databases = question.getByRole('group', { name: /^Database "/ })
    const shared = used.filter((i) => i.project === null)
    await expect(databases).toHaveCount(shared.length)
    for (const group of await databases.all()) await group.getByText('Export to a file, then delete').click()
    await question.getByRole('button', { name: 'Remove' }).click()
    await expect(question).toBeHidden({ timeout: 120_000 })
    const files = (await readdir(dir)).filter((n) => n.startsWith('export-'))
    expect(files).toHaveLength(shared.length)
    for (const file of files) expect(gunzipSync(await readFile(join(dir, file))).toString()).toMatch(/(INSERT INTO `t`|COPY public\.t )/)
    const { instances } = await call('services:list')
    for (const { id: instance } of shared) {
      const { databases: names } = project.services.find((s) => s.instance === instance)!.account!
      expect(instances.find((i) => i.id === instance)!.databases.filter((d) => names.includes(d.name)), instance).toEqual([])
    }
    console.log(`${process.platform}: ${files.length} databases exported, then deleted`)

    const keep = process.env.LIVE_CATALOG_KEEP
    if (keep) {
      await run.quit()
      await mkdir(keep, { recursive: true })
      // Windows keeps a file of a program that just ended for a moment.
      await expect(() => rename(join(data, 'builds'), join(keep, 'builds'))).toPass({ timeout: 30_000 })
    }
  } catch (e) {
    const status = JSON.stringify(await Promise.all([call('projects:statuses'), call('services:list'), call('downloads:list')]).catch(String))
    throw new Error(`${(e as Error).message}\n${status}\n${await logs(join(data, 'logs'))}`, { cause: e })
  } finally {
    await run.close()
  }
})
