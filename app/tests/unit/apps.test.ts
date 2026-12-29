import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '@shared/settings'
import { customStart, ExternalApps } from '../../src/main/apps/apps'
import { findApp, findCommand, searchPath, type Computer } from '../../src/main/apps/find'
import { KNOWN_EDITORS, KNOWN_GIT_CLIENTS } from '../../src/main/apps/known'
import { startProgram, userEnv } from '../../src/main/apps/start'
import type { SettingsStore } from '../../src/main/storage/settings'

vi.mock('electron', () => ({ shell: {} }))

const windows = process.platform === 'win32'
let dir: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws apps-')))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const program = async (...parts: string[]): Promise<string> => {
  const path = join(dir, ...parts)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '')
  await chmod(path, 0o755)
  return path
}
const mac = (): Computer => ({ platform: 'darwin', env: {}, home: dir })

describe('the applications of the user', () => {
  it.skipIf(windows)('finds a command on PATH and in the usual folders', async () => {
    const [bin, home] = [join(dir, 'bin'), join(dir, 'home')]
    const computer: Computer = { platform: 'linux', env: { PATH: `${bin}${delimiter}relative` }, home }
    expect(searchPath(computer)).toEqual(expect.arrayContaining([bin, '/usr/bin', join(home, '.local/bin')]))
    expect(searchPath(computer)).not.toContain('relative')
    const scripts = '.local/share/JetBrains/Toolbox/scripts'
    const phpstorm = await program('home', scripts, 'phpstorm')
    expect((await findApp(KNOWN_EDITORS.phpstorm, computer))!({ path: '/p/a.php', line: 3 })).toEqual([phpstorm, '--line', '3', '/p/a.php'])
    await program('bin', 'ws-test')
    await chmod(join(bin, 'ws-test'), 0o644)
    expect(await findCommand('ws-test', computer)).toBeNull()
    await chmod(join(bin, 'ws-test'), 0o755)
    expect(await findCommand('ws-test', computer)).toBe(join(bin, 'ws-test'))
    expect(await findApp(KNOWN_GIT_CLIENTS.fork, computer)).toBeNull()
  })

  it.skipIf(windows)('starts an application of macOS with its own command, or with "open"', async () => {
    const apps = join(dir, 'Applications')
    const code = await program('Applications/Visual Studio Code.app/Contents/Resources/app/bin/code')
    for (const name of ['Fork', 'PhpStorm']) await mkdir(join(apps, `${name}.app`))
    const vscode = (await findApp(KNOWN_EDITORS.vscode, mac()))!
    expect(vscode({ path: '/p/a.php', line: 3 })).toEqual([code, '--goto', '/p/a.php:3'])
    expect(vscode({ path: '/p' })).toEqual([code, '/p'])
    expect((await findApp(KNOWN_GIT_CLIENTS.fork, mac()))!({ path: '/p' })).toEqual(['/usr/bin/open', '-a', join(apps, 'Fork.app'), '/p'])
    expect((await findApp(KNOWN_EDITORS.phpstorm, mac()))!({ path: '/a', line: 2 })).toEqual(
      ['/usr/bin/open', '-n', '-a', join(apps, 'PhpStorm.app'), '--args', '--line', '2', '/a'],
    )
  })

  it.runIf(windows)('finds the newest version of an application on Windows', async () => {
    const computer: Computer = { platform: 'win32', env: { LocalAppData: dir, Path: join(dir, 'bin') }, home: dir }
    await program('GitHubDesktop', 'app-3.9.1', 'GitHubDesktop.exe')
    const newest = await program('GitHubDesktop', 'app-3.10.0', 'GitHubDesktop.exe')
    expect((await findApp(KNOWN_GIT_CLIENTS['github-desktop'], computer))!({ path: 'C:\\p' })).toEqual([newest, '--cli-open=C:\\p'])
    const git = await program('bin', 'git.exe')
    expect(await findCommand('git', computer)).toBe(git)
  })
})

describe('the choice of the user', () => {
  const external = (apps: Partial<Settings['apps']>): ExternalApps =>
    new ExternalApps({ get: () => ({ apps: { editor: null, editor_command: null, git_client: null, git_client_command: null, ...apps } }) } as unknown as SettingsStore, mac())

  it('fills the command of the user', () => {
    expect(customStart('"/my apps/e" --at {path}:{line}', 'editor')({ path: '/a b', line: 4 })).toEqual(['/my apps/e', '--at', '/a b:4'])
    expect(customStart('e -w', 'editor')({ path: '/a b' })).toEqual(['e', '-w', '/a b'])
    expect(() => customStart(' ', 'editor')).toThrow(/empty/)
  })

  it('says what is not there', async () => {
    await expect(external({ editor: 'zed' }).openFolder(dir)).rejects.toThrow(/does not find the editor/)
    await expect(external({ git_client: 'tower' }).openGitClient(dir)).rejects.toThrow(/does not find the Git client/)
    await expect(external({ editor: 'custom', editor_command: join(dir, 'gone') }).openFile({ path: dir })).rejects.toThrow(/The editor does not start/)
  })

  it('checks the editor and the terminal (LOG-6)', async () => {
    expect(await external({ editor: 'zed', terminal: 'custom' }).check()).toEqual({ editor: { state: 'missing', name: 'Zed' }, terminal: { state: 'found', name: null } })
    expect((await external({ terminal: 'konsole' }).check()).terminal).toEqual({ state: 'missing', name: 'Konsole' })
  })

  it('tells that a program failed at once', async () => {
    await expect(startProgram([process.execPath, '-e', 'process.exit(3)'], 'The editor')).rejects.toThrow('The editor does not start: it stopped with exit code 3.')
    await startProgram([process.execPath, '-e', ''], 'The editor')
  })

  it('does not give the variables of the AppImage to other programs', () => {
    const env = { APPDIR: '/tmp/.mount_x', APPIMAGE: '/a', PATH: '/tmp/.mount_x/usr/bin:/usr/bin', LD_LIBRARY_PATH: '/tmp/.mount_x/usr/lib', CHROME_DESKTOP: 'w', HOME: '/h' }
    expect(userEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/h' })
  })
})
