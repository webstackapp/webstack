import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { InstalledBuilds } from '../../src/main/catalog/installed'
import { Licences } from '../../src/main/licences'

let dir: string
let builds: InstalledBuilds
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ws-licences-'))
  builds = new InstalledBuilds(join(dir, 'builds'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

async function installed(pkg: string, more: object): Promise<void> {
  const path = join(dir, 'builds', pkg, '1.0-1')
  await mkdir(path, { recursive: true })
  const record = { package: pkg, name: pkg.toUpperCase(), kind: 'tool', line: '1', version: '1.0', revision: 1, size: 1, layout: null, extensions: [], ...more }
  await writeFile(join(path, 'build.json'), JSON.stringify(record))
  await builds.scan()
}

it('lists the builds, and finds their licence texts', async () => {
  await installed('php', { licences: ['MIT', 'PHP-3.01'], notices: 'LICENSES' })
  await installed('node', { licences: ['MIT'], notices: 'https://example.test/LICENSE' })
  await installed('bad', { licences: ['MIT'], notices: '../../secret' })
  // From an earlier version of the app.
  await installed('old', {})
  await installed('gone', {})
  const licences = new Licences({ builds, files: [], catalog: (b) => (b.package === 'old' ? { licences: ['ISC'], notices: 'https://example.test/old' } : null) })
  const { builds: list } = await licences.view()
  expect(list.map((b) => [b.name, b.licences.join(), b.notices])).toEqual([
    ['BAD', 'MIT', false], ['GONE', '', false], ['NODE', 'MIT', true], ['OLD', 'ISC', true], ['PHP', 'MIT,PHP-3.01', true],
  ])
  expect(licences.notices('php', '1.0', 1)).toEqual({ folder: join(dir, 'builds/php/1.0-1/LICENSES') })
  expect(licences.notices('old', '1.0', 1)).toEqual({ page: 'https://example.test/old' })
  for (const [pkg, version] of [['bad', '1.0'], ['gone', '1.0'], ['php', '2.0']] as const) expect(() => licences.notices(pkg, version, 1)).toThrow('does not have')
})

it('puts the lists of the libraries together', async () => {
  await writeFile(join(dir, 'vite.json'), JSON.stringify([{ name: 'zod', version: '4.0.0', identifier: 'MIT', text: 'MIT License' }]))
  await writeFile(join(dir, 'other.json'), JSON.stringify([
    { name: 'zod', version: '4.0.0', identifier: 'MIT', text: 'MIT License' },
    { name: 'serde', version: '1.0.0', licence: 'MIT OR Apache-2.0', text: null, url: 'https://example.test/serde' },
  ]))
  const files = ['vite.json', 'other.json', 'missing.json'].map((f) => join(dir, f))
  const { libraries } = await new Licences({ builds, files, catalog: () => null }).view()
  expect(libraries).toEqual([
    { name: 'serde', version: '1.0.0', licence: 'MIT OR Apache-2.0', text: null, url: 'https://example.test/serde' },
    { name: 'zod', version: '4.0.0', licence: 'MIT', text: 'MIT License', url: null },
  ])
})
