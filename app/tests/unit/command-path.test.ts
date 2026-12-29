import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { settingsSchema } from '@shared/settings'
import { CompanionClient } from '../../src/main/companion/client'
import { CommandPath } from '../../src/main/shims/command-path'
import { writeShims } from '../../src/main/shims/folder'
import { COMPANION } from '../helpers/programs'

const bash = existsSync('/bin/bash')
const profile = process.platform === 'darwin' ? '.bash_profile' : '.bashrc'
let home: string
let companion: CompanionClient

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'ws home-')))
  for (const [name, value] of Object.entries({ HOME: home, SHELL: '/bin/bash', XDG_CONFIG_HOME: join(home, 'config') })) vi.stubEnv(name, value)
  companion = new CompanionClient(COMPANION!, ['supervise', '--data', join(home, 'data')])
  companion.start()
})
afterEach(async () => {
  await companion.stop()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

// The tests of the companion check each shell and Windows.
it.skipIf(!COMPANION || !bash || process.platform === 'win32')('puts the commands in the profile and removes them (CLI-10)', async () => {
  const settings = settingsSchema.parse({ schema: 1 })
  const shims = { update: () => writeShims({ dir: join(home, 'data/shims'), companion: COMPANION!, names: ['php', 'node'] }) }
  const path = new CommandPath({ companion, settings: { get: () => settings }, shims })
  const file = join(home, profile)
  await writeFile(file, 'alias ll="ls -l"\n')
  expect(await path.status()).toEqual({ state: 'off', files: [], before: [] })
  await path.install()
  expect(await path.status()).toEqual({ state: 'on', files: [file], before: [] })
  await path.remove()
  expect(await readFile(file, 'utf8')).toBe('alias ll="ls -l"\n')

  // The lines of a Linux package look for the app.
  const packaged = new CommandPath({ companion, settings: { get: () => settings }, shims, app: '/bin/bash' })
  await packaged.install()
  expect(await readFile(file, 'utf8')).toContain(" && [ -x '/bin/bash' ]; then")
  expect((await packaged.status()).state).toBe('on')

  await writeFile(file, '# >>> webstack >>>\n')
  await expect(path.install()).rejects.toThrow(`Cannot change ${file}: the lines of Webstack are not complete.`)
})
