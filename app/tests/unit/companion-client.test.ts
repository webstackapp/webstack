// Talks to the real companion binary. Skipped if `cargo build` has not run.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ProcStateEvent } from '@shared/rpc/ProcStateEvent'
import { CompanionClient, CompanionError } from '../../src/main/companion/client'
import { DEBUG_COMPANION as exe, TEST_CHILD } from '../helpers/catalog'

it('a program that Windows blocked has a text with no code', () => {
  const error = new CompanionError({ code: -32000, message: 'Windows blocked a.exe.', data: { code: 'PROGRAM_BLOCKED' } })
  expect(error.message).toBe('Windows blocked a.exe.')
})

describe.skipIf(!existsSync(exe))('CompanionClient', () => {
  it('says hello, maps errors, and the supervisor exits when stdin closes', async () => {
    const c = new CompanionClient(exe)
    const events: string[] = []
    c.on('exit', () => events.push('exit'))
    c.start()
    const hello = await c.hello('0.0.0')
    expect(hello.protocol).toBe(1)
    expect(hello.pid).toBeGreaterThan(0)
    await expect(c.call('proc.stop', { id: 'missing' })).rejects.toBeInstanceOf(CompanionError)
    await c.stop()
    await expect(c.call('proc.list')).rejects.toThrow('companion is not running')
    // The app asked for it.
    expect(events).toEqual([])
  })

  // On Windows, only the end of the session does this.
  it.skipIf(process.platform === 'win32' || !existsSync(TEST_CHILD))('does not tell about servers that stop because the session ends', async () => {
    const c = new CompanionClient(exe, ['supervise'], 500)
    const events: string[] = []
    c.on('event', (_method, { state }: ProcStateEvent) => events.push(state))
    c.on('exit', () => events.push('exit'))
    c.start()
    const { pid } = await c.hello('0.0.0')
    await c.call('proc.start', { id: 'web', group: 'web', argv: [TEST_CHILD, 'sleep:300000'], restart: { policy: 'always' } })
    expect(events.splice(0)).toEqual(['running'])
    process.kill(pid, 'SIGTERM')
    await expect.poll(() => { try { return process.kill(pid, 0) } catch { return false } }).toBe(false)
    expect(events).toEqual([])
    // The session continues, so the app must know that nothing runs.
    await expect.poll(() => events).toEqual(['exit'])
  })

  it.skipIf(!existsSync(TEST_CHILD))('stops the servers in the correct way after a crash of the app', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'webstack-crash-'))
    const mark = join(dir, 'stopped')
    // The stop command needs some time, as for a database.
    const stop = { method: 'command', argv: [TEST_CHILD, 'sleep:500', `append:${mark}`], timeout_ms: 1500 }
    const child = JSON.stringify({ id: 'db', group: 'db', argv: [TEST_CHILD, 'sleep:300000'], cwd: dir, stop })
    const core = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', join(import.meta.dirname, '../helpers/crash.mjs'), exe, child], { stdio: ['ignore', 'pipe', 'inherit'] })
    await once(core.stdout, 'data')
    core.kill('SIGKILL')
    await expect.poll(() => readFile(mark, 'utf8').catch(() => ''), { timeout: 10_000 }).not.toBe('')
    // The child and its folder are free after the time limit of the stop.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  })
})
