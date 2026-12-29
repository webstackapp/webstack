import { open, stat } from 'node:fs/promises'

const MAX_BYTES = 1024 * 1024

/** Reads a file of a project. A pipe or a device in the folder must not stop the app, so it reads only normal files. */
export async function readSmall(path: string): Promise<string> {
  const info = await stat(path)
  if (!info.isFile()) throw new Error('it is not a file.')
  if (info.size > MAX_BYTES) throw new Error('it is too large.')
  const file = await open(path)
  try {
    return (await file.readFile('utf8')).replace(/^\ufeff/, '')
  } finally {
    await file.close()
  }
}
