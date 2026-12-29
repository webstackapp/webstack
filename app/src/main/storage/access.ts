// The access rights of the data folder.
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '@shared/result'

const run = promisify(execFile)

/**
 * Makes the data folder, or checks an existing one. It must run before the app
 * writes a file. Fails if a different user owns the folder. On Windows, this
 * also corrects the rights: Windows ignores the mode of `mkdir`, so the
 * companion does the work.
 */
export async function protectDataFolder(companion: string, folder: string, platform = process.platform): Promise<void> {
  if (platform !== 'win32') return ownFolder(folder)
  try {
    await run(companion, ['data-folder', folder], { windowsHide: true })
  } catch (e) {
    const { code, message, stderr } = e as Error & { code?: unknown; stderr?: string }
    // Without the companion, the app starts no program. It shows this in the settings.
    if (code === 'ENOENT') return
    throw new AppError('INVALID', stderr?.trim() || message, { cause: e })
  }
}

async function ownFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 }).catch((e: Error) => {
    throw new AppError('INVALID', `Webstack cannot make the folder ${folder}. ${e.message}`)
  })
  if ((await stat(folder)).uid !== process.getuid!()) {
    throw new AppError('INVALID', `The folder ${folder} belongs to a different user of this computer, so Webstack does not use it.`)
  }
}

/**
 * Some disks cannot hold a data folder: exFAT has no access rights and no
 * links, and a disk can forbid programs (`noexec`). Only a test shows this. On
 * Windows, `protectDataFolder` looks at the drive.
 */
export async function testDisk(folder: string): Promise<void> {
  const refuse = (why: string): never => {
    throw new AppError('INVALID', `Webstack cannot use the disk of ${folder}. It needs a disk that can keep access rights and links, and can start programs. ${why}`)
  }
  let dir: string | undefined
  try {
    await chmod(folder, 0o700)
    dir = await mkdtemp(join(folder, '.test-'))
    await writeFile(join(dir, 'program'), '#!/bin/sh\n', { mode: 0o700 })
    await symlink('program', join(dir, 'link'))
    // On macOS, each file of an exFAT disk can always start, and a socket is not possible there.
    await writeFile(join(dir, 'file'), '', { mode: 0o600 })
    const rights = await Promise.all([folder, join(dir, 'program'), join(dir, 'file')].map(async (p) => (await stat(p)).mode & 0o777))
    if (String(rights) !== String([0o700, 0o700, 0o600])) refuse('This disk does not keep access rights.')
    // A different process that starts at this moment can keep the new file open.
    const start = (): Promise<unknown> => run(join(dir!, 'link'))
    await start().catch((e: NodeJS.ErrnoException) => (e.code === 'ETXTBSY' ? new Promise((r) => setTimeout(r, 200)).then(start) : Promise.reject(e)))
  } catch (e) {
    if (e instanceof AppError) throw e
    refuse((e as Error).message)
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
