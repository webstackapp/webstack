import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { Project } from '@shared/project'
import type { Instance } from '@shared/service'
import { settingsSchema } from '@shared/settings'
import { cleanAll, cleaner } from '../../src/main/diagnostics/private'
import { publicSettings } from '../../src/main/diagnostics/settings'
import { zip } from '../../src/main/diagnostics/zip'

const variable = (value: string, secret = false): Project['env'][number] => ({ name: 'X', value, secret })
const project = (root: string, env: Project['env'], commandEnv: Project['env'] = []): Project =>
  ({ root, env, commands: [{ env: commandEnv }], services: [{ instance: 'a', account: { user: 'shop', password: 'ShopPassword', databases: [] } }] }) as unknown as Project
const instances = [{ admin_password: 'AdminPassword', kept: [{ user: 'old', password: 'KeptPassword', databases: [] }] }] as unknown as Instance[]
const nobody = { home: '/home/dev', user: 'dev', computer: 'dev-laptop', projects: [], instances: [] }

describe('cleaner', () => {
  it('removes passwords and values of variables', () => {
    const projects = [project('/srv/shop', [variable('sk_live_1+1=(2)'), variable('tiny'), variable('info'), variable('yes', true)], [variable('two\nlines')])]
    const clean = cleaner({ ...nobody, projects, instances })
    expect(clean('key sk_live_1+1=(2), tiny, two\nlines, yes')).toBe('key <value>, <value>, <value>, <value>')
    expect(clean('ShopPassword AdminPassword KeptPassword')).toBe('<value> <value> <value>')
    // These are ordinary words of a log.
    expect(clean('[info] destiny eyes')).toBe('[info] destiny eyes')
  })

  it('removes the login of an address', () => {
    expect(cleaner(nobody)('git fetch https://me:token@example.test/a.git x@example.test')).toBe('git fetch https://<login>@example.test/a.git x@example.test')
  })

  it('removes personal paths and names on macOS and Linux', () => {
    const clean = cleaner({ ...nobody, projects: [project('/home/dev/work/client', []), project('/srv/client', [])] })
    expect(clean('open /home/dev/work/client/index.php')).toBe('open <project folder>/index.php')
    expect(clean('/srv/client: no such folder, /home/dev/.zshrc')).toBe('<project folder>: no such folder, ~/.zshrc')
    expect(clean('/Users/example/x /home/example: dev_shop on DEV-LAPTOP, device')).toBe('/Users/<user>/x /home/<user>: <user>_shop on <computer>, device')
  })

  it('removes the paths of Windows in each form', () => {
    const clean = cleaner({ ...nobody, home: 'C:\\Users\\Dev K', user: 'Dev K', computer: 'DESKTOP-1', projects: [project('D:\\Sites\\shop', [])] })
    expect(clean('C:\\Users\\Dev K\\x, c:/users/dev k/x, "C:\\\\Users\\\\Dev K\\\\x"')).toBe('~\\x, ~/x, "~\\\\x"')
    expect(clean('D:/Sites/shop/public C:\\Users\\USER~1\\Temp desktop-1')).toBe('<project folder>/public C:\\Users\\<user>\\Temp <computer>')
  })

  it('cleans all texts of a value', () => {
    expect(cleanAll({ a: ['/home/dev/a', 1, null], b: { c: true, d: 'dev' } }, cleaner(nobody))).toEqual({ a: ['~/a', 1, null], b: { c: true, d: '<user>' } })
  })
})

describe('publicSettings', () => {
  /** Settings with a text of the user in them must be in `publicSettings`. A new one makes this test fail. */
  it('has no free text of the user', () => {
    const LIMITED = ['tld', 'php_line', 'node_line']
    const own: Record<string, Record<string, string>> = {}
    const parsed = settingsSchema.parse({ schema: 1 })
    for (const [group, schema] of Object.entries(settingsSchema.shape)) {
      for (const [key, field] of Object.entries(shape(schema))) {
        if (!LIMITED.includes(key) && field.safeParse('some private text').success) (own[group] ??= {})[key] = 'some private text'
      }
    }
    expect(own).toMatchObject({ general: { database_client: expect.anything() }, apps: { editor_command: expect.anything() }, defaults: { projects_folder: expect.anything() } })
    const settings = settingsSchema.parse({ ...parsed, ...Object.fromEntries(Object.entries(own).map(([group, values]) => [group, { ...parsed[group as 'general'], ...values }])) })
    const shown = JSON.stringify(publicSettings(settings))
    expect(shown).not.toContain('private')
    expect(shown).toContain('"http_port":80')
  })
})

/** The fields of a group, without its default. */
function shape(schema: unknown): Record<string, z.ZodType> {
  let s = schema as { shape?: Record<string, z.ZodType>; unwrap?: () => unknown }
  while (!s.shape && s.unwrap) s = s.unwrap() as typeof s
  return s.shape ?? {}
}

/** Windows and macOS have a `tar` that reads zip archives. The one of Linux does not. */
const UNPACK = {
  linux: ['/usr/bin/unzip', '-q'],
  win32: ['C:\\Windows\\System32\\tar.exe', '-xf'],
  darwin: ['/usr/bin/tar', '-xf'],
}[process.platform as 'linux'] as [string, string]

it.skipIf(!existsSync(UNPACK[0]))('writes an archive that other programs can read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'webstack-zip-'))
  const files = [{ name: 'a.json', text: '{}\n' }, { name: 'app.log', text: 'é line\n'.repeat(5000) }, { name: 'empty', text: '' }]
  await writeFile(join(dir, 'x.zip'), zip(files, new Date(2026, 11, 23, 19, 30, 10)))
  execFileSync(UNPACK[0], [UNPACK[1], 'x.zip'], { cwd: dir })
  for (const f of files) expect(await readFile(join(dir, f.name), 'utf8')).toBe(f.text)
  expect((await stat(join(dir, 'a.json'))).mtime).toEqual(new Date(2026, 11, 23, 19, 30, 10))
})
