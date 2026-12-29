// File work for the config that the user owns: `user/<server type>/*.conf` and
// `user/php/*.ini`. The app creates missing files and never changes one.
import { watch } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Project } from '@shared/project'
import { MANUAL, NEW_FILES, SERVER_SNIPPET, TOP_SNIPPET } from '../config/user-files'
import type { UserFiles } from './plan'

type ServerType = Project['server']['type']

/** Creates the missing files with a comment header (WEB-31, PHP-5). */
export async function createUserFiles(userDir: string, type: ServerType): Promise<void> {
  for (const folder of [type, 'php'] as const) {
    await mkdir(join(userDir, folder), { recursive: true, mode: 0o700 })
    for (const [name, text] of Object.entries(NEW_FILES[folder])) await createFile(join(userDir, folder, name), text)
  }
}

/** Does nothing if the file exists. */
export async function createFile(path: string, text: string): Promise<void> {
  await writeFile(path, text, { flag: 'wx', mode: 0o600 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e
  })
}

/** Reads what the programs read. The content shows if a program must load its config again. */
export async function readUserFiles(userDir: string, { type, manual }: Project['server']): Promise<UserFiles> {
  const read = async (folder: string, names: string[]) => {
    const files: Record<string, string> = {}
    for (const name of names) {
      const path = join(userDir, folder, name)
      const text = await readFile(path, 'utf8').catch(() => null)
      if (text !== null) files[path] = text
    }
    return files
  }
  const inis = (await readdir(join(userDir, 'php'))).filter((n) => n.endsWith('.ini')).sort()
  return {
    server: await read(type, [TOP_SNIPPET, SERVER_SNIPPET, ...(manual ? [MANUAL] : [])]),
    php: await read('php', inis),
  }
}

/** Gives the manual file of an earlier time a new name, because the user can need it (WEB-32). */
export async function keepManualFile(userDir: string, type: ServerType, now = new Date()): Promise<void> {
  const dir = join(userDir, type)
  const stamp = now.toISOString().slice(0, 19).replaceAll(':', '-')
  await rename(join(dir, MANUAL), join(dir, `manual.${stamp}.conf`)).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
  })
}

/**
 * Calls `changed` some time after the last change in one of the folders, so
 * an editor can write a file in more than one step. Returns a function that
 * stops it.
 */
export function watchFolders(dirs: string[], changed: () => void, wait = 300): () => void {
  let timer: NodeJS.Timeout | undefined
  const watchers = dirs.map((dir) =>
    watch(dir, { persistent: false }, () => {
      clearTimeout(timer)
      timer = setTimeout(changed, wait)
    })
      // For example, the user removed the folder. "Validate and reload" still works.
      .on('error', () => undefined),
  )
  return () => {
    clearTimeout(timer)
    for (const w of watchers) w.close()
  }
}
