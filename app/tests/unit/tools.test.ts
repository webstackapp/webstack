import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@shared/project'
import { firstWord, neededPhp, neededTools, toolLine } from '@shared/tools'
import { NO_BUILDS, type Builds, type ToolBuild } from '../../src/main/builds'
import type { PhpBuild } from '../../src/main/config/php'
import { npmPackage, projectTools, writeTools } from '../../src/main/runtime/tools'
import type { ClientPrograms } from '../../src/main/services/clients'

type Lines = Pick<Project, 'php' | 'node'>
const node = (line: string, pm: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm', pm_line: string | null = null): Lines => ({ php: null, node: { line, pm, pm_line } })
const php = (line: string): Lines => ({ php: { line, build: null, extensions: {}, custom_extensions: [], settings: {}, workers: 1 }, node: null })
const project = (lines: Partial<Lines>): Project => ({ php: null, node: null, ...lines }) as Project

describe('version lines of the tools', () => {
  const pnpm = ['8', '9', '10', '11', '12', '13']

  it('selects the newest line that works with the Node line', () => {
    expect(toolLine(node('24'), 'pnpm', pnpm)).toBe('12')
    expect(toolLine(node('24'), 'pnpm', ['9', '11', '10'])).toBe('11')
    expect(toolLine(node('20'), 'pnpm', ['9', '11', '10'])).toBe('10')
    expect(toolLine(node('16'), 'pnpm', pnpm)).toBe('8')
    expect(toolLine(node('16'), 'yarn', ['1', '3', '4'])).toBe('3')
    expect(toolLine(node('14'), 'pnpm', pnpm)).toBeNull()
  })

  it('keeps the line that the project has, for its package manager only (PM-4)', () => {
    expect(toolLine(node('24', 'pnpm', '9'), 'pnpm', pnpm)).toBe('9')
    expect(toolLine(node('24', 'yarn', '1'), 'pnpm', pnpm)).toBe('12')
  })

  it('selects Composer for the PHP line (CMP-1)', () => {
    expect(['7.0', '7.1', '7.2', '8.5', '8.10'].map((line) => toolLine(php(line), 'composer', []))).toEqual(['2.2', '2.2', '2', '2', '2'])
    expect(toolLine(node('24'), 'composer', ['2'])).toBeNull()
  })

  it('knows which tools a project needs', () => {
    expect(neededTools(node('24'))).toEqual([])
    expect(neededTools({ ...php('8.3'), node: node('24', 'pnpm').node })).toEqual(['composer', 'pnpm'])
    expect(neededTools({ ...node('24'), commands: [{ cmd: 'bunx x' }, { cmd: 'composer install' }] })).toEqual(['bun'])
  })

  it('needs PHP for its files or for a command', () => {
    const needs = (mode: string, cmd: string): string | undefined => neededPhp({ ...php('8.3'), mode, commands: [{ cmd }] })?.line
    expect([needs('php', 'x'), needs('proxy', 'php artisan'), needs('proxy', 'composer install'), needs('proxy', 'node x')]).toEqual(['8.3', '8.3', '8.3', undefined])
  })

  it.each([
    ['pnpm run dev', 'pnpm'], [' CI=1 A= node x.js', 'node'], ['npm;ls', 'npm'], ['composer', 'composer'], ['docker-compose up', 'docker-compose'],
    ['./node x', null], ['node.exe x', null], ['"node" x', null], ['A="b c" node', null], ['', null],
  ])('the first word of %j', (cmd, word) => expect(firstWord(cmd)).toBe(word))
})

it('has npm for PowerShell, which prefers a script that Windows blocks', () => {
  const builds: Builds = { ...NO_BUILDS, node: () => ({ path: '/n', version: '24.0.0', exe: '/n/node.exe' }) }
  const names = (platform: NodeJS.Platform): string[] => Object.keys(projectTools({ project: project(node('24')), platform, builds, dir: '/bin', npm: '/npm' }).files).map((f) => basename(f)).filter((f) => /^(node|npm|npx)/.test(f))
  expect(names('win32')).toEqual(['npm.cmd', 'npx.cmd'])
  expect(names('linux')).toEqual([])
})

describe('commands of a project', () => {
  let dir: string
  let bin: string
  let npm: string
  const run = (command: string): Promise<{ code: number; stdout: string; stderr: string }> => {
    const env = { ...process.env, PATH: [bin, process.env['PATH']].join(delimiter) }
    return new Promise((resolve) => {
      const done = (e: Error | null, stdout: string, stderr: string): void =>
        resolve({ code: e ? Number((e as { code?: unknown }).code) : 0, stdout, stderr })
      if (process.platform !== 'win32') execFile('/bin/sh', ['-c', command], { env }, done)
      else execFile('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { env, windowsVerbatimArguments: true }, done)
    })
  }
  const tool = (over: Partial<ToolBuild>): ToolBuild => ({ path: dir, line: '10', version: '10.1.0', commands: [], ...over })

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "ws 100% o'k-")))
    bin = join(dir, 'config', 'bin')
    npm = join(dir, 'npm')
    await writeFile(join(dir, 'tool.cjs'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(3)')
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('starts a script with the Node of the project', async () => {
    const commands = [
      { name: 'pnpm', file: join(dir, 'tool.cjs'), with: 'node' as const, args: [] },
      { name: 'pnpx', file: join(dir, 'tool.cjs'), with: 'node' as const, args: ['dlx'] },
    ]
    const builds: Builds = {
      ...NO_BUILDS,
      node: () => ({ path: dir, version: '24.0.0', exe: process.execPath }),
      tool: (id) => (id === 'pnpm' ? tool({ commands }) : null),
    }
    const tools = projectTools({ project: project(node('24', 'pnpm')), platform: process.platform, builds, dir: bin, npm })
    expect(tools.path).toEqual([bin, dirname(process.execPath), process.platform === 'win32' ? npm : join(npm, 'bin')])
    await writeTools(bin, tools)
    expect(await run('pnpm run "a b" --x=1')).toMatchObject({ code: 3, stdout: '["run","a b","--x=1"]\n' })
    expect(await run('pnpx vite')).toMatchObject({ code: 3, stdout: '["dlx","vite"]\n' })
    expect(await run('yarn install')).toMatchObject({ code: 127, stdout: '', stderr: expect.stringContaining('Yarn is not installed') as string })
    expect((await run('composer --version')).stderr).not.toContain('Webstack')
  })

  it.skipIf(process.platform !== 'win32')('removes the PowerShell scripts of global npm packages', async () => {
    const exe = join(dir, 'node.exe')
    await copyFile(process.execPath, exe)
    const cli = join(npmPackage(exe, 'win32'), 'bin')
    await mkdir(cli, { recursive: true })
    await writeFile(join(cli, 'npm-cli.js'), 'process.exit(Number(process.argv[2]))')
    const builds: Builds = { ...NO_BUILDS, node: () => ({ path: dir, version: '24.0.0', exe }) }
    await writeTools(bin, projectTools({ project: project(node('24')), platform: 'win32', builds, dir: bin, npm }))
    // The folder does not exist before the first global package.
    expect((await run('npm 0')).code).toBe(0)
    await mkdir(npm)
    for (const name of ['a b.cmd', 'a b.ps1', 'c.ps1']) await writeFile(join(npm, name), '')
    expect((await run('npm 3')).code).toBe(3)
    expect((await readdir(npm)).sort()).toEqual(['a b.cmd', 'c.ps1'])
  })

  it('says which program is missing, and removes the scripts that a project does not need', async () => {
    const commands = [{ name: 'composer', file: join(dir, 'composer.phar'), with: 'php' as const, args: [] }]
    const builds: Builds = { ...NO_BUILDS, tool: (id) => (id === 'composer' ? tool({ commands }) : null) }
    const write = (p: Partial<Lines>): Promise<void> =>
      writeTools(bin, projectTools({ project: project(p), platform: process.platform, builds, dir: bin, npm }))
    await write({ php: php('8.3').php, node: node('22').node })
    expect((await run('composer')).stderr).toContain('PHP 8.3 is not installed')
    expect((await run('npm --version')).stderr).toContain('Node 22 is not installed')
    await write(php('8.3'))
    expect((await readdir(bin)).map((f) => f.replace('.cmd', '')).sort()).toEqual(['composer', 'php'])
  })

  it('starts a program for a database with its variables, unless they are set (SVC-32)', async () => {
    const print = join(dir, 'print.cjs')
    await writeFile(print, 'console.log(process.env.PGHOST, process.env.PGPASSWORD, process.argv[2])')
    const program = (name: string, env: Record<string, string>): ClientPrograms['programs'][number] => ({ name, argv: [process.execPath, print], env, version: '17.2' })
    const clients = { programs: [program('psql', { PGHOST: '127.0.0.1', PGPASSWORD: "a'b 100%" })], missing: new Map([['mysql', 'MySQL 8.4']]), files: {} }
    const tools = projectTools({ project: project({}), platform: process.platform, builds: NO_BUILDS, dir: bin, npm, clients })
    await writeTools(bin, tools)
    expect((await run('psql x')).stdout).toBe("127.0.0.1 a'b 100% x\n")
    vi.stubEnv('PGHOST', 'db.test')
    expect((await run('psql x')).stdout).toBe("db.test a'b 100% x\n")
    vi.unstubAllEnvs()
    expect(await run('mysql')).toMatchObject({ code: 127, stderr: expect.stringContaining('MySQL 8.4 is not installed') as string })
  })

  it('puts programs on PATH, and gives cmd.exe relative paths', async () => {
    await mkdir(join(dir, 'bun'))
    const builds: Builds = {
      ...NO_BUILDS,
      php: () => ({ php: join(dir, 'php', 'php.exe') }) as PhpBuild,
      tool: (id) => (id === 'bun' ? tool({ commands: [{ name: 'bunx', file: join(dir, 'bun', 'bun.exe'), with: null, args: ['x'] }] }) : null),
    }
    const lines = { php: php('8.3').php, node: node('22', 'bun').node }
    const tools = projectTools({ project: project(lines), platform: 'win32', builds, dir: bin, npm })
    expect(tools.path).toEqual([bin, join(dir, 'php'), join(dir, 'bun'), npm])
    expect(tools.files[join(bin, 'bunx.cmd')]).toContain(`@"%~dp0${join('..', '..', 'bun', 'bun.exe')}" x %*\r\n`)
  })
})
