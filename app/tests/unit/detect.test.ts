import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectedProject, type Detection } from '@shared/detect'
import { openCore } from '../../src/main/core'
import { composerRange, detect, differences, type Available, type Preferred } from '../../src/main/projects/detect'
import { DataFolder } from '../../src/main/storage/data-folder'

const LINES: Available = {
  php: ['7.4', '8.1', '8.2', '8.3', '8.4', '8.5'], node: ['16', '18', '20', '22', '24', '25', '26'], pnpm: ['8', '9', '10'], yarn: ['1', '4'], bun: ['1'],
}

let dir: string
beforeEach(async () => (dir = await realpath(await mkdtemp(join(tmpdir(), 'ws det-')))))
afterEach(() => rm(dir, { recursive: true, force: true }))

/** An object becomes JSON. */
async function find(files: Record<string, string | object>, lines = LINES, preferred: Preferred = {}): Promise<Detection> {
  const root = join(dir, 'site')
  await rm(root, { recursive: true, force: true })
  await mkdir(root)
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return detect(root, lines, preferred)
}
const cmds = (d: Detection): string[] => d.commands.map((c) => c.cmd)

describe('presets (PRJ-21, PRJ-22)', () => {
  const next = { dependencies: { next: '16', react: '19' }, scripts: { dev: 'next dev' } }
  it.each<[string, Record<string, string | object>, Partial<Detection>]>([
    ['Laravel', { artisan: '', 'composer.json': {}, 'package.json': { devDependencies: { vite: '7' } } }, { preset: 'laravel', file: 'artisan', mode: 'php', web: { document_root: 'public', url_handling: 'front-controller' } }],
    ['Symfony', { 'symfony.lock': '{}', 'composer.json': {} }, { preset: 'symfony', web: { document_root: 'public', url_handling: 'front-controller' } }],
    ['old Symfony', { 'bin/console': '', 'composer.json': {} }, { preset: 'symfony', file: 'bin/console' }],
    ['WordPress', { 'wp-includes/version.php': '', 'index.php': '' }, { preset: 'wordpress', file: 'wp-includes', web: { document_root: '', url_handling: 'wordpress' } }],
    ['Next.js', { 'package.json': next }, { preset: 'next', mode: 'proxy' }],
    ['Nuxt', { 'package.json': { devDependencies: { nuxt: '4', vite: '7' } } }, { preset: 'nuxt', mode: 'proxy' }],
    ['Vite', { 'package.json': { devDependencies: { vite: '7' } }, 'index.html': '' }, { preset: 'vite', mode: 'proxy' }],
    ['PHP with Vite', { 'package.json': { devDependencies: { vite: '7' } }, 'composer.json': {} }, { preset: 'php', file: 'composer.json', commands: [], install: [{ id: 'composer-install', name: 'composer install', kind: 'task', cmd: 'composer install' }, { id: 'npm-install', name: 'npm install', kind: 'task', cmd: 'npm install' }] }],
    ['PHP with a public folder', { 'composer.json': {}, 'public/index.php': '' }, { preset: 'php', web: { document_root: 'public', url_handling: 'front-controller' } }],
    ['PHP files', { 'Index.PHP': '' }, { preset: 'php', file: 'Index.PHP', mode: 'php' }],
    ['Node', { 'package.json': {}, 'index.html': '' }, { preset: 'node', mode: 'proxy', commands: [] }],
    ['plain files', { 'index.html': '' }, { preset: 'static', mode: 'static' }],
    ['nothing', { 'readme.txt': '' }, { preset: 'php', file: null, mode: 'php', install: [], git: null }],
  ])('%s', async (_, files, expected) => expect(await find(files)).toMatchObject({ ...expected, notes: [] }))
})

describe('versions', () => {
  it.each([
    ['^8.2', '8.5'], ['~8.1', '8.5'], ['~8.1.0', '8.1'], ['>=7.4,<8.3', '8.2'], ['>= 7.4 < 8.3', '8.2'], ['^7.4|^8.0', '8.5'], ['7.4.* || 8.1.*', '8.1'],
    ['8.3.5', '8.3'], ['>=8.1 !=8.5.0', '8.5'], ['^8.1@stable', '8.5'], ['*', '8.5'], ['^5.6', null], ['banana', null],
  ])('gives PHP %s the line %s', async (wanted, line) => {
    const d = await find({ 'composer.json': { require: { php: wanted } } })
    expect(d.php?.value ?? null).toBe(line)
    expect(d.notes).toHaveLength(line ? 0 : 1)
    if (line) expect(d.php).toMatchObject({ wanted, file: 'composer.json' })
  })
  it.each([['^8.2', '8.4'], ['~8.1.0', '8.1'], ['8.3.5', '8.3'], ['>=8.5', '8.5']])('prefers the default line 8.4 if PHP %s permits it', async (wanted, line) => {
    expect((await find({ 'composer.json': { require: { php: wanted } } }, LINES, { php: '8.4' })).php?.value).toBe(line)
  })
  it.each([['>=20', '22'], ['latest', '26'], ['lts/*', '26'], ['20', '20']])('prefers the default line 22 if Node %s permits it', async (wanted, line) => {
    expect((await find({ '.nvmrc': wanted }, LINES, { node: '22' })).node?.value).toBe(line)
  })
  it('ignores a default line that is not available', async () => {
    expect((await find({ 'composer.json': { require: { php: '^8.1' } } }, LINES, { php: '8.0' })).php?.value).toBe('8.5')
  })
  it('keeps the parts of a Composer constraint', () => expect(composerRange('~7.4 | ~8.1, <8.4')).toBe('>=7.4.0 ^7 || >=8.1.0 ^8 <8.4'))

  it('uses the most exact file for PHP', async () => {
    const composer = { 'composer.json': { require: { php: '^8.1' }, config: { platform: { php: '8.2.10' } } } }
    expect((await find(composer)).php).toMatchObject({ value: '8.2', wanted: '8.2.10' })
    expect((await find({ ...composer, '.tool-versions': '# x\nphp 8.4.1 8.3\nnodejs 20.1.0' })).php).toMatchObject({ value: '8.4', file: '.tool-versions' })
    expect((await find({ ...composer, '.php-version': '8.3\n' })).php).toMatchObject({ value: '8.3', file: '.php-version' })
  })

  it.each([
    ['v20.11.0', '20'], ['22', '22'], ['lts/iron', '20'], ['lts/*', '26'], ['lts/jod\r\n', '22'], ['node', '26'], ['# comment\n 18.x', '18'], ['14', null],
  ])('gives .nvmrc %j the Node line %s', async (text, line) => expect((await find({ '.nvmrc': text })).node?.value ?? null).toBe(line))
  it('finds the Node line in the other files', async () => {
    expect((await find({ 'package.json': { engines: { node: '>=18 <23' } } })).node).toEqual({ value: '22', wanted: '>=18 <23', file: 'package.json' })
    expect((await find({ 'package.json': { engines: { node: '>=18' }, volta: { node: '20.1.0' } } })).node?.value).toBe('20')
    expect((await find({ '.node-version': '24', '.tool-versions': 'nodejs 18.0.0' })).node).toMatchObject({ value: '24', file: '.node-version' })
    // Without a catalog, the app does not know the lines.
    expect(await find({ '.nvmrc': '20' }, { ...LINES, node: [] })).toMatchObject({ node: null, notes: [] })
  })

  it.each<[Record<string, string | object>, string | null, string | null, number]>([
    [{ 'package.json': { packageManager: 'pnpm@9.1.0+sha512.abc' }, 'yarn.lock': '' }, 'pnpm', '9', 0],
    [{ 'package.json': { packageManager: 'npm@11.0.0' } }, 'npm', null, 0],
    [{ 'package.json': { packageManager: 'yarn@2.4.0' } }, 'yarn', null, 1],
    [{ 'package.json': { packageManager: 'other@1' }, 'bun.lockb': '' }, 'bun', null, 1],
    [{ 'yarn.lock': '' }, 'yarn', null, 0], [{ 'package-lock.json': '{}' }, 'npm', null, 0], [{}, null, null, 0],
  ])('finds the package manager in %j', async (files, pm, line, notes) => {
    const d = await find(files)
    expect([d.package_manager?.value.pm ?? null, d.package_manager?.value.line ?? null, d.notes.length]).toEqual([pm, line, notes])
  })
})

describe('commands', () => {
  const app = (dep: string, dev: string, lock: string): Record<string, string | object> => ({ 'package.json': { dependencies: { [dep]: '1' }, scripts: { dev } }, [lock]: '' })
  it.each([
    ['next', 'next dev', 'package-lock.json', 'npm run dev -- -H {hostname}'],
    ['next', 'next dev --turbopack -p 3000', 'pnpm-lock.yaml', 'pnpm run dev --port {port} -H {hostname}'],
    ['next', 'prisma generate && next dev', 'pnpm-lock.yaml', 'pnpm run dev'],
    ['nuxt', 'nuxt dev', 'yarn.lock', 'yarn run dev'],
    ['nuxt', 'nuxt dev --port 3000', 'bun.lock', 'bun run dev --port {port}'],
    ['vite', 'vite', 'package-lock.json', 'npm run dev -- --port {port} --strictPort'],
    ['vite', 'vite dev --open', 'pnpm-lock.yaml', 'pnpm run dev --port {port} --strictPort'],
    ['vite', 'vp dev', 'pnpm-lock.yaml', 'pnpm run dev --port {port} --strictPort'],
    ['vite', 'vp build', 'pnpm-lock.yaml', 'pnpm run dev'],
    ['vite', 'concurrently "vite" "tsc -w"', 'pnpm-lock.yaml', 'pnpm run dev'],
    ['express', 'node server.js', 'pnpm-lock.yaml', 'pnpm run dev'],
  ])('starts %s with the script "%s" (%s)', async (dep, dev, lock, cmd) => {
    const d = await find(app(dep, dev, lock))
    expect(cmds(d)).toEqual([cmd])
    expect(d.install.map((c) => c.cmd)).toEqual([`${cmd.split(' ')[0]} install`])
  })
  it('uses the script "start" of a Node project without "dev"', async () =>
    expect(cmds(await find({ 'package.json': { scripts: { start: 'node .' } } }))).toEqual(['npm run start']))

  it('gives a new project all values, and an install only as a task (PRJ-16)', async () => {
    const d = await find({
      artisan: '', 'pnpm-lock.yaml': '', '.nvmrc': '22',
      'composer.json': { require: { php: '^8.2', 'ext-intl': '*', 'ext-zend-opcache': '*' } },
      'package.json': { devDependencies: { vite: '7' }, scripts: { dev: 'vite' } },
    })
    const core = await openCore(new DataFolder(join(dir, 'data')))
    const p = await core.projects.create({ name: 'Shop', root: join(dir, 'site'), ...detectedProject(d, core.settings.get().defaults) })
    expect(p).toMatchObject({
      mode: 'php', php: { line: '8.5', extensions: { intl: true, opcache: true } }, node: { line: '22', pm: 'pnpm', pm_line: null }, web: { document_root: 'public', url_handling: 'front-controller' },
      commands: [
        { id: 'vite', kind: 'process', cmd: 'pnpm run dev --port {port} --strictPort', serves_http: { port: 20_001, hostname: 'vite.shop.test' } },
        { id: 'composer-install', kind: 'task', cmd: 'composer install' }, { id: 'pnpm-install', kind: 'task' },
      ],
    })
    expect(differences(p, d, null)).toEqual([])
    // Next.js in the same folder: the default Node line of the settings, if the folder asks for none.
    const next = await find(app('next', 'next dev', 'package-lock.json'))
    expect(detectedProject(next, { ...core.settings.get().defaults, node_line: '24' })).toMatchObject({ mode: 'proxy', node: { line: '24', pm: 'npm' } })
  })

  it('gives the differences of a project, each with its change (PRJ-24)', async () => {
    const core = await openCore(new DataFolder(join(dir, 'data')))
    const d = await find({ artisan: '', '.nvmrc': '22', 'composer.json': { require: { php: '8.3.*', 'ext-intl': '*', 'ext-gd': '*' } }, 'package.json': { packageManager: 'pnpm@9.0.0', devDependencies: { vite: '7' }, scripts: { dev: 'vite' } } })
    let p = await core.projects.create({ name: 'Shop', root: join(dir, 'site'), mode: 'php', php_line: '8.2', node: { line: '20' }, web: { url_handling: 'front-controller' } })
    const state = [{ name: 'intl', always: false, on: false }, { name: 'gd', always: false, on: true }]
    const list = differences(p, d, state)
    expect(list.map((x) => [x.field, x.now, x.found])).toEqual([
      ['document_root', '', 'public'], ['php', '8.2', '8.3'], ['node', '20', '22'], ['package_manager', 'npm', 'pnpm 9'], ['extension', null, 'intl'],
      ['command', null, 'pnpm run dev --port {port} --strictPort'],
    ])
    for (const { patch } of list) p = await core.projects.update('shop', patch)
    expect(differences(p, d, [{ ...state[0]!, on: true }, state[1]!])).toEqual([])
    expect(p.commands[0]!.serves_http!.hostname).toBe('vite.shop.test')
    // A folder that shows nothing changes nothing.
    expect(differences(p, await find({}), null)).toEqual([])
  })
})

describe('files that are not usual', () => {
  it('continues after files that are not valid', async () => {
    const d = await find({ 'composer.json': '{', 'package.json': '\ufeff{"dependencies":{"next":"1"},"scripts":[]}', '.nvmrc/x': '', '.php-version': 'x'.repeat(2_000_000) })
    expect(d).toMatchObject({ preset: 'next', commands: [], php: null, node: null })
    expect(d.notes).toEqual(['"composer.json" was not used: it is not valid JSON.', '".php-version" was not used: it is too large.', '".nvmrc" was not used: it is not a file.'])
    await expect(detect(join(dir, 'none'), LINES)).rejects.toMatchObject({ code: 'FOLDER_MISSING' })
    expect(await find({ 'composer.json': [1], 'package.json': 'null' })).toMatchObject({ preset: 'php', notes: [] })
  })

  it('reads the remote without its password, and the branch', async () => {
    const config = '[core]\n\tbare = false\n[remote "fork"]\n\turl = x\n[remote "origin"]\n\tfetch = +refs/heads/*\n\turl = https://user:secret@example.com/a/b.git\n'
    expect((await find({ '.git/HEAD': 'ref: refs/heads/feature/x\n', '.git/config': config })).git).toEqual({ remote: 'https://example.com/a/b.git', branch: 'feature/x' })
    expect((await find({ '.git/HEAD': '0a1b\n', '.git/config': '[remote "origin"]\nurl = git@example.com:a/b.git' })).git).toEqual({ remote: 'git@example.com:a/b.git', branch: null })
    const worktree = { '.git': 'gitdir: main/worktrees/w', 'main/worktrees/w/HEAD': 'ref: refs/heads/w', 'main/worktrees/w/commondir': '../..', 'main/config': config }
    expect((await find(worktree)).git).toEqual({ remote: 'https://example.com/a/b.git', branch: 'w' })
  })
})
