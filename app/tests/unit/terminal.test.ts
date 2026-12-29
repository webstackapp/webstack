import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '@shared/settings'
import { customTerminal, ExternalApps } from '../../src/main/apps/apps'
import type { Computer } from '../../src/main/apps/find'
import { commandLine, commandPrompt, powerShell, sessionEnv, unixShell, type Session, type ShellStart } from '../../src/main/apps/shell'
import { findTerminal } from '../../src/main/apps/terminals'
import type { SettingsStore } from '../../src/main/storage/settings'

vi.mock('electron', () => ({ shell: {} }))

const windows = process.platform === 'win32'
let dir: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ws it's-")))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }))

const write = async (files: Record<string, string>): Promise<void> => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
    await chmod(path, 0o700)
  }
}
const where = (names: string[]): string | undefined => names.flatMap((n) => ['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'].map((d) => join(d, n))).find(existsSync)

/** A project with its own `tool`. The profile of the user puts a different one first. */
async function project(command?: string[]): Promise<Session> {
  const [root, bin, other] = [join(dir, 'my site'), join(dir, 'bin'), join(dir, 'other')]
  await mkdir(root)
  await write({ [join(bin, 'tool')]: '#!/bin/sh\necho "project:$1"\n', [join(other, 'tool')]: '#!/bin/sh\necho "other:$1"\n' })
  return { folder: root, path: [bin], env: { WS_VALUE: `a'b\\c "$HOME"`, WS_SET: 'project' }, defaults: { WS_NEW: "it's", WS_OWN: 'project' }, command }
}

/** Types in the shell, as in a terminal. */
function type({ argv }: ShellStart, keys: string, env: Record<string, string>): string {
  const command = argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(' ')
  // `script` of macOS stops if its input is the socket of Node, so it gets a
  // pipe. The shell drops keys that come before its prompt, and `script` sends
  // Control+D at the end of the input.
  const [exe, run] = process.platform === 'darwin' ? ['/bin/sh', ['-c', `(sleep 1; cat; sleep 1) | script -q /dev/null ${command}`]] : ['script', ['-qec', command, '/dev/null']]
  const { stdout } = spawnSync(exe, run, { input: keys, encoding: 'utf8', timeout: 20_000, env: { PATH: '/usr/bin:/bin', TERM: 'dumb', HOME: dir, ...env } })
  return stdout
}

describe.skipIf(windows)('the shell of the project terminal (CLI-1)', () => {
  it('tells the terminal of macOS the folder of the project', async () => {
    const session = { ...(await project()), folder: join(dir, 'my site', 'été') }
    await mkdir(session.folder)
    const start = unixShell(session, { dir: join(dir, 'run'), shell: '/bin/sh', platform: 'darwin' })
    await write(start.files)
    const out = type(start, 'exit\n', {})
    const path = session.folder.split('/').map(encodeURIComponent).join('/')
    expect(out).toContain(`\u001b]7;file://${hostname()}${path}\u0007`)
    expect(new URL(`file://${path}`).pathname).toBe(encodeURI(session.folder))
    expect(Object.values(unixShell(session, { dir, shell: '/bin/sh', platform: 'linux' }).files).join()).not.toContain('file://')
  })

  const profile = (path: string, set: string): string => `${set.replace('NAME', 'PATH').replace('VALUE', path)}\n${['WS_SET', 'WS_OWN'].map((n) => set.replace('NAME', n).replace('VALUE', 'profile')).join('\n')}\n`
  const SHELLS: Record<string, { files: string[]; set: string }> = {
    zsh: { files: ['.zshrc'], set: 'export NAME="VALUE"' },
    bash: { files: ['.bashrc', '.bash_profile'], set: 'export NAME="VALUE"' },
    fish: { files: ['.config/fish/config.fish'], set: 'set -gx NAME "VALUE"' },
  }

  for (const [name, { files, set }] of Object.entries(SHELLS)) {
    const shell = where([name])
    it.skipIf(!shell)(`puts the project first after the profile of ${name}`, async () => {
      const session = await project()
      const path = name === 'fish' ? `${join(dir, 'other')}" $PATH "/usr/bin` : `${join(dir, 'other')}:$PATH`
      await write(Object.fromEntries(files.map((f) => [join(dir, f), `${profile(path, set)}echo profile-ran\n`])))
      const start = unixShell(session, { dir: join(dir, 'run'), shell: shell!, platform: process.platform })
      await write(start.files)
      const out = type(start, 'tool now; echo "at:$PWD"; printf "v:%s\\n" "$WS_VALUE:$WS_SET:$WS_NEW:$WS_OWN"\necho "left:$WEBSTACK_TERMINAL$WEBSTACK_RUN$ZDOTDIR:"\nexit\n', {})
      expect(out).toContain('profile-ran')
      expect(out).toContain('project:now')
      expect(out).toContain(`at:${session.folder}`)
      expect(out).toContain(`v:a'b\\c "$HOME":project:it's:profile`)
      expect(out).toContain('left::')
    })

    it.skipIf(!shell)(`runs a command in ${name}, and then the user can type`, async () => {
      const session = await project(['tool', "it's $HOME"])
      const start = unixShell(session, { dir: join(dir, 'run'), shell: shell!, platform: process.platform })
      await write(start.files)
      const out = type(start, `echo then:${name === 'fish' ? '(math 1+1)' : '$((1+1))'}; tool typed\nexit\n`, {})
      expect(out.match(/project:it's \$HOME/g)).toHaveLength(1)
      expect(out).toContain('then:2')
      expect(out).toContain('project:typed')
    })
  }

  it('gives the environment to a shell that it does not know', async () => {
    const start = unixShell(await project(['tool', 'x y']), { dir: join(dir, 'run'), shell: '/bin/sh', platform: 'linux' })
    await write(start.files)
    const out = type(start, 'tool typed\nexit\n', {})
    expect(out).toContain('project:x y')
    expect(out).toContain('project:typed')
  })

  it('uses the folder of zsh that the user selected', async () => {
    const shell = where(['zsh'])
    if (!shell) return
    const start = unixShell(await project(), { dir: join(dir, 'run'), shell, platform: 'linux' })
    await write({ ...start.files, [join(dir, 'z', '.zshrc')]: 'echo own-folder\n' })
    expect(type(start, 'echo "z:$ZDOTDIR"\nexit\n', { ZDOTDIR: join(dir, 'z') })).toMatch(new RegExp(`own-folder[^]*z:${dir}/z`))
  })
})

describe('the shells of Windows', () => {
  it.runIf(windows)('gives the environment to PowerShell after the profile', async () => {
    const [root, bin] = [join(dir, 'my; site'), join(dir, 'bin')]
    await mkdir(root)
    await write({ [join(bin, 'tool.cmd')]: '@echo project:%~1:%WS_VALUE%\r\n' })
    const session: Session = { folder: root, path: [bin], env: { WS_VALUE: 'é "x"' }, defaults: { WS_NEW: 'new', WS_OWN: 'project' }, command: ['tool', 'a b'] }
    const { files, argv } = powerShell(session, { dir, exe: 'powershell.exe' })
    await write(files)
    const [exe, ...args] = argv.filter((a) => a !== '-NoExit')
    const out = execFileSync(exe!, [...args.slice(0, -1), `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${args.at(-1)}; 'at:' + (Get-Location).Path; 'v:' + $env:WS_VALUE + ':' + $env:WS_NEW + ':' + $env:WS_OWN`], { encoding: 'utf8', env: { ...process.env, WS_OWN: 'terminal' } })
    expect(out).toContain('project:a b:')
    expect(out).toContain(`at:${root}`)
    expect(out).toContain('v:é "x":new:terminal')
  }, 60_000)

  it('has no double quotes in the code for PowerShell', () => {
    const { argv, files } = powerShell({ folder: `C:\\it's`, path: ['C:\\b'], env: { A: '"' } }, { dir: 'C:\\d', exe: 'p.exe' })
    expect(argv.at(-1)).not.toContain('"')
    expect(argv.at(-1)).toContain(`-LiteralPath 'C:\\it''s'`)
    expect(JSON.parse(files['C:\\d\\environment.json']!)).toEqual({ path: 'C:\\b;', env: { A: '"' }, defaults: {} })
  })

  it('starts the Command Prompt with a command', () => {
    const command = ['git', 'clone', 'https://x/?a&b']
    expect(commandPrompt({ folder: '', path: [], env: {}, command }, 'cmd.exe').argv).toEqual(['cmd.exe', '/k', 'git clone "https://x/?a&b"'])
    expect(sessionEnv({ Path: 'C:\\w', A: '1' }, { path: ['C:\\p'], env: { a: '2' }, defaults: { PATH: 'x', b: '3' } }, 'win32')).toEqual({ Path: 'C:\\p;C:\\w', a: '2', b: '3' })
  })
})

describe('the terminals', () => {
  const program = async (...parts: string[]): Promise<string> => {
    const path = join(dir, ...parts)
    await write({ [path]: '' })
    return path
  }

  it.skipIf(windows)('opens the applications of macOS', async () => {
    const mac: Computer = { platform: 'darwin', env: {}, home: dir }
    for (const app of ['iTerm', 'Ghostty', 'Warp']) await mkdir(join(dir, 'Applications', `${app}.app`), { recursive: true })
    // The computer can have the real application, which comes first.
    const app = (name: string): string => (existsSync(`/Applications/${name}.app`) ? '' : dir) + `/Applications/${name}.app`
    expect((await findTerminal('iterm', mac))!.start('/p', ['/s.command'])).toEqual(['/usr/bin/open', '-a', app('iTerm'), '/s.command'])
    expect((await findTerminal('ghostty', mac))!.start('/p', ['/s.command'])).toEqual(
      ['/usr/bin/open', '-n', '-a', app('Ghostty'), '--args', '--working-directory=/p', '-e', '/s.command'],
    )
    expect((await findTerminal('warp', mac))!.start('/p', ['/s.command'])).toEqual(['/usr/bin/open', '-a', app('Warp'), '/s.command'])
    expect(await findTerminal('konsole', mac)).toBeNull()
  })

  it.skipIf(windows)('runs a command in the terminals of Linux', async () => {
    const linux: Computer = { platform: 'linux', env: { PATH: join(dir, 'bin') }, home: dir }
    const konsole = await program('bin', 'konsole')
    expect((await findTerminal('konsole', linux))!.start('/p', ['/s'])).toEqual([konsole, '--workdir', '/p', '-e', '/s'])
    const standard = await program('bin', 'xdg-terminal-exec')
    expect((await findTerminal('system', linux))!.start('/p', ['/s'])).toEqual([standard, '/s'])
  })

  it('opens the terminals of Windows', async () => {
    const wt = await program('Microsoft', 'WindowsApps', 'wt.exe')
    const computer: Computer = { platform: 'win32', env: { LOCALAPPDATA: dir }, home: dir }
    if (windows) expect((await findTerminal('windows-terminal', computer))!.start('C:\\a;b', ['p.exe', 'x; y'])).toEqual([wt, '-d', 'C:\\a\\;b', 'p.exe', 'x\\; y'])
    const { start } = (await findTerminal('powershell', computer))!
    expect(start('C:\\my p', ['p.exe', '-Command', `a 'b'; c`])).toEqual(['cmd.exe', '/d', '/s', '/c', `"start "" /d "C:\\my p" p.exe -Command "a 'b'; c""`])
  })

  it('fills the command of the user', () => {
    const terminal = customTerminal('kitty --directory={folder} {command}')
    expect(terminal.runs).toBe(true)
    expect(terminal.start('/my p', ['sh', '/a b'])).toEqual(['kitty', '--directory=/my p', 'sh', '/a b'])
    expect(customTerminal('foo {folder}').runs).toBe(false)
  })

  it.skipIf(windows)('gives the variables to the shell and not to the terminal', async () => {
    const out = join(dir, 'out')
    const terminal = join(dir, 'terminal')
    await write({ [terminal]: `#!/bin/sh\n{ echo "$PWD|$WS_VALUE$WS_NEW|$*"; printenv PATH; } >'${out.replaceAll("'", `'\\''`)}'\n` })
    const apps = { terminal: 'custom', terminal_command: `"${terminal}" -e {command}` }
    const external = new ExternalApps({ get: () => ({ apps }) as Settings } as unknown as SettingsStore, { platform: process.platform, env: { ...process.env, SHELL: '/bin/bash' }, home: dir })
    const run = join(dir, 'run', 'terminal')
    await external.openTerminal({ folder: dir, path: [join(dir, 'bin')], env: { WS_VALUE: 'secret' }, defaults: { WS_NEW: 'secret' } }, run)
    expect(await readFile(out, 'utf8')).toBe(`${dir}||-e ${join(run, 'project.command')}\n${process.env['PATH']}\n`)
    expect(await readFile(join(run, 'env.sh'), 'utf8')).toMatch(/WS_VALUE='secret'[^]*WS_NEW='secret'/)
    await expect(external.openTerminal({ folder: join(dir, 'gone'), path: [], env: {} }, run)).rejects.toThrow(/does not exist/)
  })
})

it('writes a command as the user can type it', () => {
  expect(commandLine(['git', 'clone', "it's"], 'linux')).toBe(`git clone 'it'\\''s'`)
  expect(commandLine(['git', '-C', 'C:\\my p'], 'win32')).toBe('git -C "C:\\my p"')
})
