// electron-builder runs this before it makes each package.
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative } from 'node:path'
import process, { env } from 'node:process'

// The version of the AppImage tools. Also in `toolsets` of electron-builder.yml.
const APPIMAGE_TOOLS = '1.0.3'

/**
 * electron-builder copies six old libraries from its tools into the AppImage.
 * The app loads only libnotify, for the notifications, and not each system has
 * it. One of the others has the GPL as its licence. This gives electron-builder a
 * copy of the tools with only libnotify.
 */
async function appImageTools(arch) {
  const require = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
  const { getAppImageTools } = require('app-builder-lib/out/toolsets/linux.js')
  const { mksquashfs, runtimeLibraries } = await getAppImageTools(APPIMAGE_TOOLS, arch)
  const tools = dirname(mksquashfs)
  const copy = mkdtempSync(join(tmpdir(), 'webstack-appimage-tools-'))
  process.once('exit', () => rmSync(copy, { recursive: true, force: true }))
  cpSync(tools, copy, { recursive: true, verbatimSymlinks: true, filter: (from) => from !== join(tools, 'lib') })
  cpSync(runtimeLibraries, join(copy, relative(tools, runtimeLibraries)), {
    recursive: true, verbatimSymlinks: true, filter: (from) => from === runtimeLibraries || basename(from).startsWith('libnotify.so.'),
  })
  return copy
}

export default async function ({ targetPresentableName, arch }) {
  // fpm makes the file list of the pacman package (`.MTREE`) with the first
  // `bsdtar` on PATH, and the list then has the user of the build computer.
  // The `bsdtar` in the folder `pacman` writes root, which owns the installed files.
  if (targetPresentableName === 'pacman') env.PATH = [join(import.meta.dirname, 'pacman'), env.PATH].join(delimiter)
  if (targetPresentableName === 'AppImage') env.APPIMAGE_TOOLS_PATH ??= await appImageTools(arch)
}
