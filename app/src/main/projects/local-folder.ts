// On Windows, a project must be on a local drive: `cmd.exe` cannot use
// a network folder as its current folder, and folders of WSL are network folders.
// Windows also starts no program in a folder with a path of more than 258 characters.
import { realpath } from 'node:fs/promises'
import { AppError } from '@shared/result'

/** `\\server\share` or `\\?\UNC\server\share`, but not `\\?\C:\folder`. */
export const isNetworkPath = (path: string): boolean => /^[\\/]{2}(?![?.][\\/])|^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(path)

/** Shorter than the limit of Windows, because the files of the project are also in the path. */
export const MAX_PATH = 240

/** The real path of a drive letter for a network folder is the network path. */
export async function checkLocal(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'win32') return
  if (path.length > MAX_PATH) {
    throw new AppError('INVALID', `The path of the folder has ${path.length} characters: "${path}". On Windows, PHP, Node and Git can only use a folder with a path of ${MAX_PATH} characters or less.`)
  }
  // First the path itself, because an answer from the network can take long.
  if (isNetworkPath(path) || isNetworkPath(await realpath(path).catch(() => ''))) {
    throw new AppError('INVALID', `"${path}" is a network folder or a folder of WSL. On Windows, a project must be on a drive of this computer.`)
  }
}
