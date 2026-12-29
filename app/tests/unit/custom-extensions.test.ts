import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProcRun } from '@shared/rpc/ProcRun'
import type { ProcRunResult } from '@shared/rpc/ProcRunResult'
import { NO_BUILDS, type Builds } from '../../src/main/builds'
import { CompanionClient } from '../../src/main/companion/client'
import { openCore, type Core } from '../../src/main/core'
import { CustomExtensions } from '../../src/main/runtime/custom-extensions'
import { DataFolder } from '../../src/main/storage/data-folder'
import { COMPANION, FPM, realBuilds } from '../helpers/programs'

let dir: string
let core: Core
let runs: { ini: string; path: string | undefined }[]
/** What PHP prints for a load line of `php.ini`. Null: PHP loads the extension. */
let say: (line: string) => string | null

const at = ' in Unknown on line 0\n'
const companion = {
  async call<T>(_method: string, params: unknown): Promise<T> {
    const { argv, env } = params as ProcRun
    const ini = await readFile(argv[2]!, 'utf8')
    runs.push({ ini, path: env?.['PATH'] })
    const loads = ini.match(/^(zend_)?extension = .*$/gm) ?? []
    const errors = loads.map(say)
    const stdout = ['Core', ...loads.filter((_, i) => errors[i] === null)].join(',')
    return { exit_code: 0, stdout: `x\n${stdout}`, stderr: errors.filter(Boolean).join(''), timed_out: false } satisfies ProcRunResult as T
  },
}
const builds: Builds = {
  ...NO_BUILDS,
  php: (line) => (line === '7.4' ? null : { path: '/b', version: `${line}.1`, php: '/b/php', fpm: null, cgi: null, extDir: '/b/ext', extensions: [] }),
}
const make = (platform: NodeJS.Platform = 'linux') => new CustomExtensions({ ...core, companion, builds, platform, env: { PATH: '/bin' } })
const file = async (name: string, content = 'get_module') => {
  await mkdir(join(dir, 'from'), { recursive: true })
  await writeFile(join(dir, 'from', name), content)
  return join(dir, 'from', name)
}
const list = () => core.projects.get('shop').php!.custom_extensions
const copies = () => readdir(core.data.projectExtensions('shop'), { recursive: true }).then((l) => l.sort())

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-ext-')))
  core = await openCore(new DataFolder(join(dir, 'data')))
  await mkdir(join(dir, 'shop'))
  await core.projects.create({ name: 'Shop', root: join(dir, 'shop'), mode: 'php', php_line: '8.3' })
  runs = []
  say = () => null
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

describe('CustomExtensions', () => {
  it('copies a file, replaces it, and deletes the old copy', async () => {
    const ext = make()
    const path = await file('My Ext (1).so')
    await ext.add('shop', [path])
    await rm(path)
    expect(list()).toEqual([{ id: 'my-ext-1', file: 'My_Ext__1_.so', type: 'php', line: '8.3', on: true }])
    await ext.add('shop', [await file('My Ext (1).so', 'new')])
    expect(list().map((e) => e.id)).toEqual(['my-ext-1-2'])
    await ext.clean('shop')
    expect(await copies()).toEqual(['my-ext-1-2', join('my-ext-1-2', 'My_Ext__1_.so')])
    expect(await readFile(join(core.data.projectExtensions('shop'), 'my-ext-1-2', 'My_Ext__1_.so'), 'utf8')).toBe('new')
    await ext.remove('shop', 'my-ext-1-2')
    await ext.clean('shop')
    expect(list()).toEqual([])
    expect(await copies()).toEqual([])
    // The files of the check do not stay.
    expect((await readdir(core.data.projectRun('shop'))).filter((n) => n.startsWith('check'))).toEqual([])
  })

  it('refuses a file that PHP does not load, and shows only the new message', async () => {
    const ext = make()
    await ext.add('shop', [await file('old.so')])
    say = (line) => `Warning: PHP Startup: Unable to load dynamic library '${line.split("'")[1]}' (tried: /x (GLIBCXX_3.4.32 not found), /y (z))${at}`
    await expect(ext.add('shop', [await file('new.so')])).rejects.toThrow(/^new\.so does not load: GLIBCXX_3\.4\.32 not found\nThe file was compiled on a system that is too new\./)
    expect(list().map((e) => e.file)).toEqual(['old.so'])
    expect(await copies()).toEqual(['old', join('old', 'old.so')])
  })

  it('finds the type', async () => {
    const ext = make()
    say = (line) => (line.startsWith('zend_') ? null : `Warning: PHP Startup: Invalid library (maybe not a PHP library) 'x'${at}`)
    await ext.add('shop', [await file('a.so', 'zend_extension_entry')])
    expect(runs).toHaveLength(2)
    await ext.add('shop', [await file('b.so')])
    expect(list().map((e) => e.type)).toEqual(['zend', 'zend'])
  })

  it('checks a file again when it goes on, and only for its PHP line', async () => {
    const ext = make()
    await ext.add('shop', [await file('a.so')])
    await ext.switch('shop', 'a', false)
    say = () => `Warning: Module "a" is already loaded${at}`
    await expect(ext.switch('shop', 'a', true)).rejects.toThrow('already loaded')
    say = () => null
    await core.projects.update('shop', { php: { line: '8.4' } })
    await expect(ext.switch('shop', 'a', true)).rejects.toThrow('a.so is for PHP 8.3.')
    await ext.add('shop', [await file('a.so')])
    expect(list().map(({ id, line, on }) => [id, line, on])).toEqual([['a', '8.3', false], ['a-2', '8.4', true]])
    await core.projects.update('shop', { php: { line: '7.4' } })
    await expect(ext.add('shop', [await file('a.so')])).rejects.toThrow('PHP 7.4 is not installed.')
    await expect(core.projects.update('shop', { php: { custom_extensions: [] } })).rejects.toThrow()
  })

  it('keeps the DLL files that an extension needs on Windows', async () => {
    const ext = make('win32')
    const [main, lib] = [await file('php_imagick.dll'), await file('CORE_RL_a.dll')]
    await expect(ext.add('shop', [lib, await file('b.dll')])).rejects.toThrow('starts with "php_"')
    await expect(ext.add('shop', [await file('imagick.so')])).rejects.toThrow('".dll"')
    await ext.add('shop', [lib, main])
    expect(await copies()).toEqual(['php-imagick', join('php-imagick', 'CORE_RL_a.dll'), join('php-imagick', 'php_imagick.dll')])
    // Windows looks for the other files in the folders of PATH.
    expect(runs.map((r) => r.path).sort()).toEqual(['/bin', `${join(core.data.projectExtensions('shop'), 'php-imagick')};/bin`])
  })
})

// The PHP packages of Debian and Ubuntu have each extension as a file.
const api = (await readdir('/usr/lib/php').catch(() => [])).filter((n) => /^\d{8}$/.test(n)).at(-1) ?? ''
const real = join('/usr/lib/php', api)
const shmop = await readFile(join(real, 'shmop.so')).catch(() => null)

describe.skipIf(!COMPANION || !FPM || !shmop)('custom extensions with a real PHP', () => {
  it('loads extensions of the two types, and refuses damaged files', async () => {
    const client = new CompanionClient(COMPANION!, ['supervise', '--data', core.data.path])
    client.start()
    try {
      await client.hello('0.0.0')
      const ext = new CustomExtensions({ ...core, companion: client, builds: await realBuilds(dir) })
      await ext.add('shop', [join(real, 'shmop.so')])
      await ext.add('shop', [join(real, 'opcache.so')])
      expect(list().map(({ file, type }) => [file, type])).toEqual([['shmop.so', 'php'], ['opcache.so', 'zend']])
      await expect(ext.add('shop', [await file('text.so', '<?php')])).rejects.toThrow(/^text\.so does not load: .*(too short|invalid ELF header)$/)
      const cut = join(dir, 'cut.so')
      await writeFile(cut, shmop!.subarray(0, 5000))
      await expect(ext.add('shop', [cut])).rejects.toThrow(/cut\.so/)
      const debug = join(dir, 'debug.so')
      await writeFile(debug, Buffer.from(shmop!.toString('latin1').replace(`API${api},NTS`, `API${api},TS\0`), 'latin1'))
      await ext.switch('shop', 'shmop', false)
      await expect(ext.add('shop', [debug])).rejects.toThrow('These options need to match')
      expect(list()).toHaveLength(2)
    } finally {
      await client.stop()
    }
  }, 30_000)
})
