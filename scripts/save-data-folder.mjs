// Saves the settings files of a data folder for the tests, so the next versions
// of the app are tested with files that a released version made.
// Usage: node scripts/save-data-folder.mjs <data folder> <version of the app>
// Use a folder with test projects. The script removes passwords, the values of
// variables, the home folder and the path of the data folder.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The files with a format that a newer version must read. */
const FILES = /^(settings\.json|(projects|instances)\/[^/]+\.json|builds\/[^/]+\/[^/]+\/build\.json|run\/(window|last-running)\.json)$/

export const isSaved = (path) => FILES.test(path)

/** The same content without private data. */
export function neutral(value, home, folder) {
  if (typeof value === 'string') return value.replaceAll(folder, '/home/user/webstack').replaceAll(home, '/home/user')
  if (Array.isArray(value)) return value.map((v) => neutral(v, home, folder))
  if (value === null || typeof value !== 'object') return value
  const secret = typeof value.name === 'string' && typeof value.value === 'string' && 'secret' in value
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (v !== null && /password$/.test(key)) return [key, 'password']
      return [key, secret && key === 'value' ? 'value' : neutral(v, home, folder)]
    }),
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [path, version] = process.argv.slice(2)
  if (!path || !/^\d+\.\d+\.\d+/.test(version ?? '')) throw new Error('Usage: save-data-folder.mjs <data folder> <version>')
  const folder = resolve(path)
  const target = join(dirname(fileURLToPath(import.meta.url)), '../app/tests/data-folders', version)
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(folder, join(e.parentPath, e.name)).replaceAll(sep, '/'))
    .filter(isSaved)
  if (!files.includes('settings.json')) throw new Error(`${folder} is not a data folder`)
  for (const file of files) {
    const text = JSON.stringify(neutral(JSON.parse(readFileSync(join(folder, file), 'utf8')), homedir(), folder), null, 2)
    mkdirSync(dirname(join(target, file)), { recursive: true })
    writeFileSync(join(target, file), `${text}\n`)
  }
  console.log(`${files.length} files saved in ${target}`)
}
