import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { firstTime, markLine, markLines, withoutTime } from '@shared/log'
import { AppLog } from '../../src/main/logs/app-log'
import { LogReader } from '../../src/main/logs/reader'
import { AppError } from '../../src/shared/result'
import type { ProjectRegistry } from '../../src/main/projects/registry'
import { DataFolder } from '../../src/main/storage/data-folder'

describe('markLine', () => {
  const utc = Date.UTC(2026, 11, 21, 20, 49, 5)
  const local = new Date(2026, 11, 21, 20, 49, 5).getTime()
  it.each([
    ['nginx error', '2026/12/21 20:49:05 [error] 45#0: *12 connect() failed', local, 'error'],
    ['nginx emergency', '2026/12/21 20:49:05 [emerg] 45#0: bind() failed', local, 'error'],
    ['nginx access', '127.0.0.1 - [2026-12-21T21:49:05+01:00] "GET / HTTP/1.1" 200 12 "-" "curl"', utc, 'info'],
    ['server error in the access log', '::1 - [2026-12-21T20:49:05+00:00] "GET /x HTTP/1.1" 502 12', utc, 'error'],
    ['missing page in the access log', '::1 - [2026-12-21T20:49:05+00:00] "GET /x HTTP/1.1" 404 12', utc, 'warn'],
    ['PHP in a named zone', '[21-Dec-2026 21:49:05 Europe/Rome] PHP Warning:  Undefined variable $a', utc, 'warn'],
    ['PHP in UTC', '[21-Dec-2026 20:49:05 UTC] PHP Fatal error:  Uncaught Error', utc, 'error'],
    ['PHP message of the user', '[21-Dec-2026 20:49:05 UTC] hello', utc, null],
    ['PHP-FPM', '[21-Dec-2026 20:49:05] NOTICE: ready to handle connections', local, 'info'],
    ['Caddy', '{"level":"warn","ts":1797886145,"msg":"x"}', 1797886145000, 'warn'],
    ['the app', '2026-12-21T20:49:05.000Z [info] started', utc, 'info'],
    ['other text', '#0 /srv/index.php(3): f()', null, null],
    ['bad JSON', '{"level":', null, null],
  ])('%s', (_name, line, time, level) => expect(markLine(line)).toEqual({ time, level }))
})

describe('markLines', () => {
  const error = '2026-12-21T20:49:05.000Z [error] x'
  const time = Date.UTC(2026, 11, 21, 20, 49, 5)
  it('gives the lines with no time the time of the line before them', () => {
    expect(markLines(['a', error, '#0 b', '[warning] c'], 7)).toEqual([{ time: 7, level: null }, { time, level: 'error' }, { time, level: 'error' }, { time, level: 'error' }])
    expect(markLines(['a'], null)).toEqual([{ time: null, level: null }])
  })
  it('finds the first time', () => {
    expect(firstTime(['a', error, 'b'])).toBe(time)
    expect(firstTime(['a'])).toBeNull()
  })
})

describe('withoutTime', () => {
  it.each([
    ['2026/12/21 20:49:05 [error] 45#0: *12 connect() failed', '[error] 45#0: *12 connect() failed'],
    ['127.0.0.1 - [2026-12-21T21:49:05+01:00] "GET / HTTP/1.1" 200 12', '"GET / HTTP/1.1" 200 12'],
    ['[21-Dec-2026 21:49:05 Europe/Rome] PHP Warning:  Undefined variable $a', 'PHP Warning:  Undefined variable $a'],
    ['2026-12-21T20:49:05.000Z [info] started', '[info] started'],
    ['#0 /srv/index.php(3): f()', '#0 /srv/index.php(3): f()'],
  ])('%s', (line, text) => expect(withoutTime(line)).toBe(text))
})

describe('log files', () => {
  let dir: string
  let data: DataFolder
  let logs: LogReader
  const file = (name: string) => join(data.projectLogs('shop'), name)

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ws-log-'))
    data = new DataFolder(dir)
    const get = (id: string) => {
      if (id !== 'shop') throw new AppError('NOT_FOUND', 'no project')
      return { id }
    }
    logs = new LogReader(data, { get } as unknown as ProjectRegistry)
    await mkdir(data.projectLogs('shop'), { recursive: true })
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('lists the logs of a project and the global logs', async () => {
    for (const n of ['b.log', 'a.log', 'a.log.1', 'x.txt']) await writeFile(file(n), '')
    await mkdir(join(data.logs, 'router'))
    await writeFile(join(data.logs, 'router', 'caddy.log'), '')
    for (const id of ['mysql-8.4-shared', '.hidden']) {
      await mkdir(join(data.logs, 'instances', id), { recursive: true })
      await writeFile(join(data.logs, 'instances', id, 'server.log'), '')
    }
    expect(await logs.sources('shop')).toEqual(['a.log', 'b.log'])
    expect(await logs.sources(null)).toEqual(['router/caddy.log', 'instances/mysql-8.4-shared/server.log'])
  })

  it('reads only log files', async () => {
    for (const s of ['../../settings.json', '../x.log', 'a.log.1', '', 'router/caddy.log', '..\\x.log']) {
      expect(() => logs.path('shop', s), s).toThrow('There is no log')
    }
    for (const s of ['caddy.log', 'projects/a.log', 'router/../x.log', '../router/caddy.log', 'instances/server.log', 'instances/../server.log', 'router/shop/a.log']) {
      expect(() => logs.path(null, s), s).toThrow('There is no log')
    }
    await expect(logs.read('../shop', 'a.log', null)).rejects.toThrow('no project')
  })

  it('follows new lines and keeps a line that is not complete', async () => {
    expect(await logs.read('shop', 'a.log', null)).toEqual({ text: '', cursor: null, modified: null, skipped: false })
    await writeFile(file('a.log'), 'one\ntwo\nthr')
    const a = await logs.read('shop', 'a.log', null)
    expect(a).toMatchObject({ text: 'one\ntwo\n', skipped: false })
    await utimes(file('a.log'), 100, 100)
    expect((await logs.read('shop', 'a.log', a.cursor)).modified).toBe(100_000)
    await appendFile(file('a.log'), 'ee è\n')
    const b = await logs.read('shop', 'a.log', a.cursor)
    expect(b.text).toBe('three è\n')
    expect((await logs.read('shop', 'a.log', b.cursor)).text).toBe('')
  })

  it('reads the end of the old file after a rotation', async () => {
    await writeFile(file('a.log'), 'one\n')
    const a = await logs.read('shop', 'a.log', null)
    await appendFile(file('a.log'), 'two\n')
    await rename(file('a.log'), file('a.log.1'))
    // The new file does not exist yet.
    const between = await logs.read('shop', 'a.log', a.cursor)
    expect(between).toEqual({ text: '', cursor: a.cursor, modified: null, skipped: false })
    await writeFile(file('a.log'), 'three\n')
    expect(await logs.read('shop', 'a.log', between.cursor)).toMatchObject({ text: 'two\nthree\n', skipped: false })
  })

  it('starts again when the file is shorter', async () => {
    await writeFile(file('a.log'), 'one\ntwo\n')
    const a = await logs.read('shop', 'a.log', null)
    await writeFile(file('a.log'), 'new\n')
    expect((await logs.read('shop', 'a.log', a.cursor)).text).toBe('new\n')
  })

  it('reads only the end of a large file', async () => {
    const line = `${'x'.repeat(99)}\n`
    await writeFile(file('a.log'), line.repeat(10_000))
    const a = await logs.read('shop', 'a.log', null)
    expect(a.skipped).toBe(true)
    expect(a.text.length).toBeLessThanOrEqual(256 * 1024)
    expect(a.text.split('\n').slice(0, -1).every((l) => l.length === 99)).toBe(true)
  })

  it('writes the app log and rotates it', async () => {
    const log = new AppLog(data, 60)
    log.write('info', 'first')
    log.write('warn', 'second')
    log.write('error', 'third')
    expect(await readFile(`${log.file}.1`, 'utf8')).toMatch(/\[info\] first\n.*\[warn\] second\n$/)
    expect(await readFile(log.file, 'utf8')).toMatch(/^\S+Z \[error\] third\n$/)
    if (process.platform !== 'win32') expect((await stat(log.file)).mode & 0o777).toBe(0o600)
  })
})
