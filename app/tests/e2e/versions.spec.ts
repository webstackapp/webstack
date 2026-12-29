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
