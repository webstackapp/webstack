// The data folder that the user selected (DATA-4). The settings are in
// the data folder, so its path is in a file in the folder of the app window.
// The companion reads this file too (`app_folder` in companion/cli/src/lib.rs).
import { mkdir, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/result'
import { SETTINGS_SCHEMA, type Settings } from '@shared/settings'
import { isNetworkPath } from '../projects/local-folder'
import { protectDataFolder, testDisk } from './access'
import { DataFolder, usualDataFolder } from './data-folder'
import { writeJson } from './json-file'

const SCHEMA = 1
const folder = z.string().refine(isAbsolute)
const fileSchema = z.object({
  schema: z.literal(SCHEMA),
  path: folder,
  /** The next start copies the data folder to `to`. `commands`: they were on the `PATH`. */
  move: z.object({ to: folder, commands: z.boolean() }).optional(),
  /** What the app does after a move: delete the old folder, and put the commands on the `PATH` again. */
  rest: z.object({ folder: folder.nullable(), commands: z.boolean() }).optional(),
})
type Saved = z.output<typeof fileSchema>
export type Rest = NonNullable<Saved['rest']>

/** The new folder has this file during a move. `move_data.rs` copies only to a folder with it. */
const MARK = '.webstack-move'

/** The builds have long paths. Windows and the programs of the catalog have a limit. */
const MAX_LENGTH = 100

/** The system makes these files in a folder that the user opens. */
const SYSTEM_FILES = new Set(['.DS_Store', '.localized', 'desktop.ini', 'Thumbs.db'])

export interface ChoiceOptions {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  home: string
  /** The folder of the app window (`userData` of Electron). */
  profile: string
  /** The companion in the app. */
  companion: string
  /** The folder of the installed app. An update on Windows deletes what is in it. */
  app: string | null
  /** The name of the account. */
  user: string
}

/** A folder that Webstack can use. */
export interface Candidate {
  path: string
  /** It has the data of an earlier installation. */
  existing: boolean
}

/** What Webstack can use in place of a folder that it cannot open. */
export interface Suggestion {
  path: string
  /** The usual folder, because the user selected the other one. */
  usual: boolean
}

/** A move that the user started, and that is not complete. */
export interface PendingMove {
  from: string
  to: string
  commands: boolean
}

export class DataFolderChoice {
  private readonly file: string
  private readonly usual: string

  constructor(private readonly o: ChoiceOptions) {
    this.file = join(o.profile, 'data-folder.json')
    this.usual = usualDataFolder(o.env, o.platform, o.home)
  }

  /** `WEBSTACK_DATA` has priority, so a choice would have no effect. */
  get fixed(): boolean {
    return !!this.o.env['WEBSTACK_DATA']
  }

  /** The path that the user selected. Null: the usual folder. */
  async selected(): Promise<string | null> {
    return (await this.read())?.path ?? null
  }

  private async read(): Promise<Saved | null> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    try {
      return fileSchema.parse(JSON.parse(text))
    } catch {
      // Not the usual folder: the projects of the user would not be there.
      throw new AppError('INVALID', `The file ${this.file} is damaged, so Webstack does not know where its data folder is.`)
    }
  }

  /** The data folder of this start. The error tells the user why Webstack cannot use it. */
  async open(): Promise<DataFolder> {
    const selected = this.fixed ? null : await this.selected()
    // `use` made this file. Without it, a new empty folder would hide the data of the user.
    if (selected && !(await exists(join(selected, 'settings.json')))) {
      throw new AppError('FOLDER_MISSING', `Webstack does not find its data folder ${selected}. If it is on an external disk, connect the disk.`)
    }
    const path = this.o.env['WEBSTACK_DATA'] || selected || this.usual
    await protectDataFolder(this.o.companion, path, this.o.platform)
    return new DataFolder(path)
  }

  async suggestion(): Promise<Suggestion | null> {
    if (await this.selected().catch(() => true)) return { path: this.usual, usual: true }
    // Only on Windows, all users have the same usual folder.
    if (this.o.platform !== 'win32') return null
    const names = [...(/^[\w.-]{1,30}$/.test(this.o.user) ? [this.o.user] : []), '2', '3', '4', '5']
    for (const path of names.map((name) => `${this.usual}-${name}`)) {
      // An error: it belongs to a different user too.
      const content = await this.content(path).catch(() => 'other')
      if (content !== 'other') return { path, usual: false }
    }
    return null
  }

  /**
   * The folder to use when the user selects `folder`: the folder itself, or a
   * new one in it if it has other files. `current`: the folder in use.
   */
  async check(folder: string, current: string | null): Promise<Candidate> {
    let path = resolve(folder)
    this.checkPath(path)
    let content = dirname(path) === path ? 'other' : await this.content(path)
    if (content === 'other') {
      path = join(path, basename(this.usual))
      this.checkPath(path)
      content = await this.content(path)
    }
    if (content === 'other') throw new AppError('INVALID', `The folder ${path} has files that are not from Webstack. Select a different folder.`)
    const real = await realPath(path)
    const { app, platform } = this.o
    // The companion also refuses it, but only after the question to the user.
    if (platform === 'win32' && [path, real].some(isNetworkPath)) {
      throw new AppError('INVALID', `The folder ${path} is on the network. Webstack needs a folder on a drive of this computer.`)
    }
    if (app && inside(await realPath(app), real)) throw new AppError('INVALID', `The folder ${path} is in the folder of the app. An update would delete the data.`)
    if (current) {
      const old = await realPath(current)
      if (real === old) throw new AppError('INVALID', `Webstack already uses the folder ${path}.`)
      if (inside(old, real)) throw new AppError('INVALID', `The folder ${path} is in the data folder that Webstack uses now. Select a different folder.`)
    }
    return { path, existing: content === 'data' }
  }

  /** Makes the folder, and uses it from the next start. `settings` are for a new folder. */
  async use(path: string, settings: Settings | { schema: number } = { schema: SETTINGS_SCHEMA }): Promise<void> {
    await this.make(path, async () => {
      const file = join(path, 'settings.json')
      if (!(await exists(file))) await writeJson(file, settings)
    })
    await this.save({ path })
  }

  /** Makes and tests the folder. Deletes it again if `fill` fails. */
  private async make(path: string, fill: () => Promise<void>): Promise<void> {
    // The first folder that is new.
    const made = this.o.platform === 'win32' ? undefined : await mkdir(path, { recursive: true, mode: 0o700 }).catch(() => undefined)
    try {
      await protectDataFolder(this.o.companion, path, this.o.platform)
      if (this.o.platform !== 'win32') await testDisk(path)
      await fill()
    } catch (e) {
      if (made) await rmdir(path).catch(() => undefined)
      throw e
    }
  }

  private async save({ path, move, rest }: Omit<Saved, 'schema'>): Promise<void> {
    if (path === this.usual && !move && !rest) await rm(this.file, { force: true })
    else await writeJson(this.file, { schema: SCHEMA, path, move, rest })
  }

  /** Makes the new folder of a move. */
  async prepareMove(path: string): Promise<void> {
    await this.make(path, () => writeFile(join(path, MARK), ''))
  }

  /** The next start does the move. Call it when all programs have stopped. */
  async saveMove({ from, to, commands }: PendingMove): Promise<void> {
    await this.save({ path: from, move: { to, commands } })
  }

  async pendingMove(): Promise<PendingMove | null> {
    // `open` shows the error of a damaged file.
    const saved = this.fixed ? null : await this.read().catch(() => null)
    return saved?.move ? { from: saved.path, ...saved.move } : null
  }

  /** The copy is complete, so the app uses it from now on. */
  async completeMove({ from, to, commands }: PendingMove): Promise<void> {
    await this.save({ path: to, rest: { folder: from, commands } })
    await rm(join(to, MARK), { force: true })
  }

  /** The app uses the old folder again. The new one must have only the mark. */
  async cancelMove({ from, to, commands }: PendingMove): Promise<void> {
    await this.save({ path: from, rest: commands ? { folder: null, commands } : undefined })
    await rm(join(to, MARK), { force: true }).catch(() => undefined)
    await rmdir(to).catch(() => undefined)
  }

  async rest(): Promise<Rest | null> {
    return this.fixed ? null : ((await this.read())?.rest ?? null)
  }

  async saveRest(rest: Rest | null): Promise<void> {
    const saved = await this.read()
    if (saved) await this.save({ path: saved.path, rest: rest ?? undefined })
  }

  private checkPath(path: string): void {
    const { platform } = this.o
    const name = platform === 'win32' ? path.replace(/^[A-Za-z]:/, '') : path
    // `:` and `;` separate the folders in `PATH`. The config files of the servers cannot have the others.
    // eslint-disable-next-line no-control-regex
    const bad = /[\u0000-\u001f\u007f"{}:;]/.exec(name)?.[0]
    if (bad) throw new AppError('INVALID', `Webstack cannot use the folder ${path}, because its path has the character ${JSON.stringify(bad)}.`)
    // eslint-disable-next-line no-control-regex
    if (platform === 'win32' && /[^\u0000-\u007f]/.test(path)) {
      throw new AppError('INVALID', `PHP on Windows cannot use the folder ${path}. Select a path that has only the letters A to Z, digits and simple characters, for example D:\\Webstack.`)
    }
    if (Buffer.byteLength(path) > MAX_LENGTH) throw new AppError('INVALID', `The path ${path} is too long. Webstack can use ${MAX_LENGTH} characters at most.`)
  }

  private async content(path: string): Promise<'empty' | 'data' | 'other'> {
    let names: string[]
    try {
      names = await readdir(path)
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException
      if (code === 'ENOENT') return 'empty'
      throw new AppError('INVALID', code === 'ENOTDIR' ? `${path} is not a folder.` : `Webstack cannot open the folder ${path}. ${message}`)
    }
    const schema = await settingsVersion(join(path, 'settings.json'))
    if (schema !== null) {
      if (schema > SETTINGS_SCHEMA) throw new AppError('NEWER_SCHEMA', `The data in ${path} comes from a newer version of Webstack.`)
      return 'data'
    }
    // On macOS, the usual folder is also the folder of the app window.
    if (this.o.platform === 'darwin' && path === this.usual) return 'empty'
    // The mark stays if the disk was not connected when the user cancelled a move.
    return names.every((name) => SYSTEM_FILES.has(name) || name === MARK) ? 'empty' : 'other'
  }
}

/** Null: these are not the settings of Webstack. Other programs also have a file with this name. */
async function settingsVersion(file: string): Promise<number | null> {
  try {
    const { schema } = JSON.parse(await readFile(file, 'utf8')) as { schema?: unknown }
    return typeof schema === 'number' ? schema : null
  } catch {
    return null
  }
}

/** Another error than "missing" is for the program that opens the file. */
export const exists = (file: string): Promise<boolean> =>
  stat(file).then(() => true, (e: NodeJS.ErrnoException) => !['ENOENT', 'ENOTDIR'].includes(e.code ?? ''))

/** The path without links. The last parts can be missing. */
async function realPath(path: string): Promise<string> {
  return realpath(path).catch(async () => (dirname(path) === path ? path : join(await realPath(dirname(path)), basename(path))))
}

function inside(folder: string, path: string): boolean {
  const way = relative(folder, path)
  return way === '' || !(isAbsolute(way) || /^\.\.([/\\]|$)/.test(way))
}

/** Nothing of the user is in the folder: no project, build, database or global package. */
export async function isUnused(data: DataFolder): Promise<boolean> {
  const folders = [data.projects, data.instances, data.builds, data.npm, data.serviceData]
  const lists = await Promise.all(folders.map((folder) => readdir(folder).catch(() => [])))
  return lists.every((names) => !names.length)
}
