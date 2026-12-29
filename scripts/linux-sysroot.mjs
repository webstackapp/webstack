// The files of the oldest C library (glibc) that the app supports on Linux: 2.35
// (PLT-3). A program that is linked with a newer one does not start on an older
// system, so the companion is linked with this one. check-glibc.mjs
// also starts programs with it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const GLIBC = '2.35'
export const TARGET = 'x86_64-unknown-linux-gnu'

// Packages of Ubuntu 22.04. The snapshot does not change.
const SOURCE = 'https://snapshot.ubuntu.com/ubuntu/20220501T000000Z/pool/main'
const PACKAGES = {
  'g/glibc/libc6_2.35-0ubuntu3_amd64.deb': 'ea9a27e0ebdd0cfc9c750d94f8074f3a35d1f97dcc77ae04c370fb498a6b6db2',
  'g/glibc/libc6-dev_2.35-0ubuntu3_amd64.deb': 'cc37cab5c60bcfe4bbf289a8002f369949a41ed46e8b51a0503a001099370c56',
  'l/linux/linux-libc-dev_5.15.0-25.25_amd64.deb': '1b2a93020593c9e94a25f750ce442da5a6e8ff48a20f52cec92dfc3fa35336d8',
  'g/gcc-12/libgcc-s1_12-20220319-1ubuntu1_amd64.deb': 'c9a93721431be07557c810d7e1b24c3b3c51f398334ded104362a68a415b9e61',
}

/** The content of one file in an `ar` archive, which is the format of a .deb file. */
export function arMember(archive, name) {
  for (let at = 8; at + 60 <= archive.length; ) {
    const header = archive.toString('latin1', at, at + 60)
    const size = Number(header.slice(48, 58))
    if (header.slice(0, 16).trim().replace(/\/$/, '') === name) return archive.subarray(at + 60, at + 60 + size)
    // The files start at even positions.
    at += 60 + size + (size % 2)
  }
  throw new Error(`${name} is not in the archive`)
}

async function download(path, sha256) {
  // The server of the snapshots can be slow or not available for a moment.
  for (let left = 3; ; left--) {
    try {
      const response = await fetch(`${SOURCE}/${path}`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = Buffer.from(await response.arrayBuffer())
      const found = createHash('sha256').update(data).digest('hex')
      if (found !== sha256) throw new Error(`the SHA-256 is ${found}`)
      return data
    } catch (e) {
      if (left === 0) throw new Error(`${path}: ${e.message}`, { cause: e })
      await new Promise((resolve) => setTimeout(resolve, 5000))
    }
  }
}

/** Gives the folder with the files. Downloads them the first time (7 MB). */
export async function linuxSysroot(root) {
  const id = createHash('sha256').update(JSON.stringify(PACKAGES)).digest('hex').slice(0, 8)
  const goal = join(root, 'target', `sysroot-glibc-${GLIBC}-${id}`)
  if (existsSync(goal)) return goal
  mkdirSync(join(root, 'target'), { recursive: true })
  const dir = mkdtempSync(join(root, 'target', 'sysroot-'))
  try {
    for (const [path, sha256] of Object.entries(PACKAGES)) {
      const tar = join(dir, 'data.tar')
      writeFileSync(tar, zstdDecompressSync(arMember(await download(path, sha256), 'data.tar.zst')))
      execFileSync('tar', ['-xf', tar, '-C', dir, '--no-same-owner'])
      rmSync(tar)
    }
    // The link of the package has a full path, which would be a file of this computer.
    const loader = join(dir, 'lib64/ld-linux-x86-64.so.2')
    rmSync(loader)
    symlinkSync('../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', loader)
    renameSync(dir, goal)
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return goal
}

/** The variables that make cargo and the C compiler use the folder. */
export function sysrootEnv(sysroot, env = process.env) {
  const name = TARGET.replaceAll('-', '_')
  const flag = `--sysroot=${sysroot}`
  // gcc of Debian looks in the folders of this computer first, also with --sysroot.
  const libs = ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu'].map((dir) => join(sysroot, dir))
  const link = [flag, `-B${libs[0]}`, ...libs.map((dir) => `-L${dir}`)]
  const add = (key, value) => ({ [key]: [env[key], value].filter(Boolean).join(' ') })
  return {
    ...add(`CARGO_TARGET_${name.toUpperCase()}_RUSTFLAGS`, link.map((arg) => `-Clink-arg=${arg}`).join(' ')),
    ...add(`CFLAGS_${name}`, flag),
    ...add(`CXXFLAGS_${name}`, flag),
  }
}
