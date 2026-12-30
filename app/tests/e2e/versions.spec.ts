// The notice for a version file with a new value (CLI-19).
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { VersionChange } from '../../src/shared/detect'
import { launch } from './launch'

test('a new value of a version file waits for the user', async () => {
  const run = await launch()
  try {
    const { app, window, dir } = run
    const root = join(dir, 'docs')
    await mkdir(root)
    await window.evaluate(
      (r) => (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', { name: 'Docs', root: r, mode: 'static', node: { line: '22', pm: 'npm', pm_line: null } }),
      root,
    )
    await window.reload()
    await window.getByRole('link', { name: 'Docs' }).first().click()
    // Without a catalog, the app does not know the available versions. So the test sends the event.
    const change: VersionChange = { project: 'docs', field: 'node', file: '.nvmrc', wanted: '^24.1', now: '22', found: '24', patch: { node: { line: '24' } as never } }
    await app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('versions:change', [c]), change)
    const notice = window.getByRole('status').filter({ hasText: '.nvmrc now asks for Node ^24.1. The project uses Node 22. It can change to Node 24.' })
    await expect(notice.getByRole('button', { name: 'Ignore' })).toBeVisible()
    if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'versions.png') })
    await notice.getByRole('button', { name: 'Apply' }).click()
    await expect(window.getByRole('link', { name: 'Docs' }).first()).toBeVisible()
    await expect.poll(() => window.evaluate(async () => {
      const list = await (globalThis as unknown as { webstack: { invoke(c: string): Promise<{ projects: { project: { node: { line: string } } }[] }> } }).webstack.invoke('projects:list')
      return list.projects[0]!.project.node.line
    })).toBe('24')
  } finally {
    await run.close()
  }
})

test('the project screen helps with an address of Vite that Safari does not load', async () => {
  const run = await launch()
  try {
    const { app, window, dir } = run
    const root = join(dir, 'lara')
    await mkdir(root)
    await window.evaluate(
      (r) => (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke('projects:create', { name: 'Lara', root: r, mode: 'php', php_line: '8.5' }),
      root,
    )
    await window.reload()
    await window.getByRole('link', { name: 'Lara' }).first().click()
    // Only macOS looks for the file, so the test sends the event.
    const send = (list: string[]): Promise<void> => app.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows()[0]!.webContents.send('vite-http:change', l), list)
    await send(['lara'])
    const notice = window.getByRole('status').filter({ hasText: 'Then add this to the Vite config: server: { origin: process.env.WEBSTACK_DEV_URL }' })
    await expect(notice).toContainText('Give the Vite process its own address in "Processes".')
    await expect(notice.getByRole('button', { name: 'Copy the line' })).toBeVisible()
    await expect(notice.getByRole('button', { name: 'Close' })).toBeVisible()
    if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'vite-http.png') })
    await send([])
    await expect(notice).toBeHidden()
  } finally {
    await run.close()
  }
})
