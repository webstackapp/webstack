// The log viewer follows files on disk (LOG-1 to LOG-3).
import { appendFile, mkdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { choose, launch, type Running } from './launch'

let run: Running
test.beforeEach(async () => {
  run = await launch()
})
test.afterEach(() => run.close())

test('project logs: combined, filter, level, pause and clear', async () => {
  const { window, dir } = run
  await mkdir(join(dir, 'shop'))
  await window.evaluate(
    (root) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke(
        'projects:create',
        { name: 'Shop', root, mode: 'static' },
      ),
    join(dir, 'shop'),
  )
  const logs = join(dir, 'data', 'logs', 'projects', 'shop')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'nginx-access.log'), '::1 - [2026-12-21T10:00:02Z] "GET /two HTTP/1.1" 200 5\n')
  await writeFile(join(logs, 'php-error.log'), '[21-Dec-2026 10:00:01 UTC] PHP Warning:  one\n[21-Dec-2026 10:00:03 UTC] PHP Fatal error:  three\n')
  // A file with no times has the time of its last change.
  const vite = join(logs, 'command-vite.log')
  await writeFile(vite, 'old\n')
  await utimes(vite, new Date('2026-12-21T10:00:02.500Z'), new Date('2026-12-21T10:00:02.500Z'))
  await window.reload()
  await window.getByRole('link', { name: 'Shop' }).first().click()
  await window.getByRole('tab', { name: 'Logs' }).click()

  const lines = window.getByRole('log').locator('> div')
  await expect(lines).toHaveText([/one/, /two/, /old/, /three/])
  await choose(window.getByLabel('Level'), 'Warnings and errors')
  await expect(lines).toHaveText([/one/, /three/])
  await window.getByLabel('Filter lines').fill('FATAL')
  await expect(lines).toHaveText([/three/])
  await choose(window.getByLabel('Level'), 'All levels')
  await window.getByLabel('Filter lines').fill('')

  await window.getByRole('button', { name: 'Pause' }).click()
  await appendFile(join(logs, 'php-error.log'), '[21-Dec-2026 10:00:04 UTC] four\n')
  // Longer than one read interval.
  await window.waitForTimeout(1000)
  await expect(lines).toHaveCount(4)
  await window.getByRole('button', { name: 'Resume' }).click()
  await expect(lines).toHaveText([/one/, /two/, /old/, /three/, /four/])
  // A new line has the time of its arrival.
  await appendFile(vite, 'new\n')
  await expect(lines).toHaveText([/one/, /two/, /old/, /three/, /four/, /\d\d:\d\d:\d\d.*new/])

  await choose(window.getByLabel('Log', { exact: true }), 'nginx access')
  await expect(lines).toHaveText([/two/])
  await window.getByRole('button', { name: 'Clear' }).click()
  await expect(lines).toHaveCount(0)
  await appendFile(join(logs, 'nginx-access.log'), '::1 - [2026-12-21T10:00:05Z] "GET /five HTTP/1.1" 200 5\n')
  await expect(lines).toHaveText([/five/])
})

test('the app log is in the global logs', async () => {
  const { window } = run
  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('link', { name: 'About' }).click()
  await window.getByRole('link', { name: 'App, router and service logs' }).click()
  await expect(window.getByRole('log')).toContainText('[info] Webstack')
})
