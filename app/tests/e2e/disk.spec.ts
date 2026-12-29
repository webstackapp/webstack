// The section "Disk space" of the settings (APP-35, LOG-4).
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launch, type Running } from './launch'

let run: Running
test.afterEach(() => run.close())

test('shows the sizes, clears the download cache and limits the logs', async () => {
  run = await launch()
  const { window, dir } = run
  const data = join(dir, 'data')
  for (const [folder, size] of [['builds/php/8.3.1-1', 3_000_000], ['downloads', 2_000_000]] as const) {
    await mkdir(join(data, folder), { recursive: true })
    await writeFile(join(data, folder, 'file'), Buffer.alloc(size))
  }
  await window.getByRole('link', { name: 'Settings' }).click()
  await window.getByRole('navigation', { name: 'Settings of the app' }).getByRole('link', { name: 'Disk space' }).click()
  await expect(window.getByText(data, { exact: true })).toBeVisible()
  await expect(window.getByTestId('disk-downloads')).toHaveText('2 MB')
  await expect(window.getByTestId('disk-total')).toContainText('free on this disk')
  if (process.env.SCREENSHOT_DIR) await window.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'disk-space.png') })

  const clear = window.getByRole('button', { name: 'Clear download cache' })
  await clear.click()
  await expect(window.getByTestId('disk-downloads')).toHaveText('0 kB')
  await expect(clear).toBeDisabled()
  expect(await readdir(join(data, 'downloads'))).toEqual([])

  const size = window.getByLabel('Largest log file')
  await size.fill('0')
  await size.press('Enter')
  await expect(window.getByRole('alert')).toBeVisible()
  await size.fill('25')
  await size.press('Enter')
  await expect.poll(async () => JSON.parse(await readFile(join(data, 'settings.json'), 'utf8'))).toMatchObject({ logs: { max_mb: 25 } })
})
