// Smoke test: the built app starts, shows the main window and finds the companion.
// Run after `pnpm build` (root). On Linux CI without a display, use xvfb-run.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launch } from './launch'

test('app starts and shows the main window', async () => {
  const { window, dir, close } = await launch()
  await expect(window.getByRole('heading', { name: 'Webstack' })).toBeVisible()
  await expect(window.getByText('No projects yet.')).toBeVisible()
  if (process.env.SCREENSHOT) await window.screenshot({ path: process.env.SCREENSHOT })
  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('link', { name: 'About' }).click()
  await expect(window.getByTestId('companion')).toHaveText(/^webstack \d+\.\d+\.\d+/)
  // The renderer has no Node access (NFR-6).
  expect(await window.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe('undefined')
  // The core answers over IPC, and refuses a bad project with a reason.
  const created = await window.evaluate(
    (root) =>
      (globalThis as unknown as { webstack: { invoke(c: string, p: unknown): Promise<unknown> } }).webstack.invoke(
        'projects:create',
        { name: 'Smoke', root, mode: 'static' },
      ),
    join(dir, 'missing'),
  )
  expect(created).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
  await close()
})

test('the installer can close the app', async () => {
  const { app, dir, close } = await launch()
  const closed = app.waitForEvent('close')
  // The options have the profile, so this reaches the app of this test only.
  const [exe, ...args] = await app.evaluate(() => [process.execPath, ...process.argv.slice(1)])
  const second = spawn(exe!, [...args, '--quit'], { cwd: dir, stdio: 'ignore' })
  await closed
  if (second.exitCode === null) await new Promise((resolve) => second.once('exit', resolve))
  expect(second.exitCode).toBe(0)
  await close()
})

// macOS sends `activate` to the process that quits, and starts no second one.
for (const during of ['before-quit', 'will-quit', null] as const) {
  test(during ? `a start while the app quits is not lost (${during})` : 'the app does not start again after a usual quit', async () => {
    const { app, dir, close } = await launch()
    const file = join(dir, 'relaunch')
    const closed = app.waitForEvent('close')
    // On Linux, a shell starts the program again.
    const program = join(dir, 'program')
    await writeFile(program, `#!/bin/sh\n: > '${file}'\n`, { mode: 0o755 })
    await app.evaluate(({ app }, [path, event, program]) => {
      if (process.platform === 'linux') process.execPath = program
      else app.relaunch = () => process.getBuiltinModule('node:fs').writeFileSync(path, '')
      if (event) app.once(event as 'will-quit', () => app.emit('activate'))
      setTimeout(() => app.quit())
    }, [file, during, program] as const)
    await closed
    if (during) await expect.poll(() => existsSync(file)).toBe(true)
    else {
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(existsSync(file)).toBe(false)
    }
    await close()
  })
}
