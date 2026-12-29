// Lists the libraries of the app that are not in the lists of Vite: the crates
// of the companion, Electron, the icons and the parts of the installers (APP-36).
// "About" shows them.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const LICENCE_FILE = /^(licen[cs]e|copying|unlicense|notice)/i

/**
 * The files with the licence texts. If the user of a library can choose between
 * licences, the MIT text is sufficient, and the long Apache text is not in the list.
 */
export function licenceFiles(names, licence) {
  const all = names.filter((n) => LICENCE_FILE.test(n)).sort()
  const choice = / OR |\//.test(licence ?? '') && !/ AND /.test(licence ?? '')
  const mit = all.filter((n) => /mit/i.test(n))
  return choice && mit.length ? mit : all
}

/** The same for a C library. zstd offers the GPL as an alternative, and only the programs of xz have it. */
export function librarySources(names) {
  const all = licenceFiles(names).filter((n) => !/gpl/i.test(n))
  const named = all.filter((n) => /^licen/i.test(n))
  return named.length ? named : all
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
const folders = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)

/** `sources`: the folder also has the source of a C library, with its own licence. */
function texts(dir, licence, sources = false) {
  const own = licenceFiles(files(dir), licence).map((n) => join(dir, n))
  const more = sources ? folders(dir).flatMap((f) => librarySources(files(join(dir, f))).map((n) => join(dir, f, n))) : []
  return [...new Set([...own, ...more].map((f) => readFileSync(f, 'utf8').trim()))].join('\n\n') || null
}

/** The crates that are a part of `root`: no tools for the build, and no test dependencies. */
export function crates(metadata, root) {
  const packages = new Map(metadata.packages.map((p) => [p.id, p]))
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]))
  const found = new Set()
  const add = (id) => {
    if (found.has(id)) return
    found.add(id)
    for (const { pkg, dep_kinds } of nodes.get(id).deps) {
      const isMacro = packages.get(pkg).targets.some((t) => t.kind.includes('proc-macro'))
      if (!isMacro && dep_kinds.some((k) => k.kind === null)) add(pkg)
    }
  }
  add(metadata.packages.find((p) => p.name === root).id)
  return [...found].map((id) => packages.get(id)).filter((p) => p.source !== null)
}

const ENTITIES = { lt: '<', gt: '>', quot: '"', amp: '&' }
const plain = (html) =>
  html.replace(/<[^>]*>/g, '').replace(/&(?:#(\d+)|(\w+));/g, (all, code, name) => (code ? String.fromCodePoint(code) : (ENTITIES[name] ?? all))).trim()

/**
 * The licences of the crates in the Rust standard library, from the file
 * COPYRIGHT-library.html of the compiler. Crates with the same text are together.
 * The list also has the crates for other systems.
 */
export function standardLibraryTexts(html) {
  const together = new Map()
  for (const part of html.split('<h3>').slice(1)) {
    const name = plain(part.slice(0, part.indexOf('</h3>'))).replace(/^\P{L}+/u, '')
    const licence = plain(/<b>License:<\/b>(.*)/.exec(part)[1])
    const found = new Map([...part.matchAll(/<summary>(.*?)<\/summary>\s*<pre>(.*?)<\/pre>/gs)].map(([, file, text]) => [plain(file), plain(text)]))
    const text = licenceFiles([...found.keys()], licence).map((f) => found.get(f)).join('\n\n')
    together.set(text, [...(together.get(text) ?? []), `${name}: ${licence}`])
  }
  if (!together.size) throw new Error('The list of the crates in the Rust standard library has a new format.')
  return [...together].map(([text, names]) => `${names.join('\n')}\n\n${text}`.trim()).join('\n\n---\n\n')
}

/**
 * What electron-builder puts in the installers. The texts are in scripts/licences.
 * The Windows installer has NSIS and four of its plug-ins. The AppImage has a start
 * program, the runtime, and libnotify (app/build/artifact-build-started.mjs).
 */
export function installerParts(target) {
  if (/windows/.test(target)) {
    return [
      { file: 'nsis', name: 'NSIS', version: '3.0.4.1', licence: 'Zlib AND bzip2-1.0.6 AND CPL-1.0', url: 'https://nsis.sourceforge.io' },
      { file: 'nsis-uac', name: 'NSIS plug-in UAC', version: '', licence: 'Zlib', url: 'https://nsis.sourceforge.io/UAC_plug-in' },
      { file: 'nsis-stdutils', name: 'NSIS plug-in StdUtils', version: '1.1.4', licence: 'LGPL-2.1-or-later', url: 'https://github.com/lordmulder/stdutils' },
      { file: 'nsis7z', name: 'NSIS plug-in Nsis7z', version: '19.00', licence: 'LZMA-SDK-9.22', url: 'https://nsis.sourceforge.io/Nsis7z_plug-in' },
      { file: 'nsis-winshell', name: 'NSIS plug-in WinShell', version: '', licence: null, url: 'https://nsis.sourceforge.io/WinShell_plug-in' },
    ]
  }
  if (/linux/.test(target)) {
    return [
      {
        file: 'appimage-runtime', name: 'AppImage runtime', version: '20251108',
        licence: 'MIT AND LGPL-2.1-only AND BSD-2-Clause AND BSD-3-Clause AND Zlib', url: 'https://github.com/AppImage/type2-runtime',
      },
      { file: 'libnotify', name: 'libnotify', version: '0.7.7', licence: 'LGPL-2.1-or-later', url: 'https://gitlab.gnome.org/GNOME/libnotify' },
    ]
  }
  return []
}

/** Most licences ask for their text in each copy of the program. */
export function checkTexts(list) {
  const missing = list.filter((l) => !l.text).map((l) => l.name)
  if (missing.length) throw new Error(`No licence text for ${missing.join(', ')}. Add scripts/licences/<name>.txt.`)
}

/** Writes the list to `goal`. `target`: the Rust target of the companion. Default: this computer. */
export function writeLicences(root, goal, target) {
  const rust = execFileSync('rustc', ['-vV'], { cwd: root, encoding: 'utf8' })
  const value = (name) => new RegExp(`^${name}: (.+)$`, 'm').exec(rust)[1]
  const system = target ?? value('host')
  const metadata = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', system], {
      cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28,
    }),
  )
  const require = createRequire(join(root, 'app', 'package.json'))
  const npm = (name, title) => {
    const file = require.resolve(`${name}/package.json`)
    const { version, license, homepage, repository } = JSON.parse(readFileSync(file, 'utf8'))
    return { name: title, version, licence: license, text: texts(dirname(file), license), url: homepage ?? repository?.url ?? repository ?? null }
  }
  // For parts without a text of the licence in their package.
  const kept = (name) => {
    const file = join(root, 'scripts/licences', `${name}.txt`)
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : null
  }
  const rustDocs = join(execFileSync('rustc', ['--print', 'sysroot'], { cwd: root, encoding: 'utf8' }).trim(), 'share/doc/rust')
  const rustTexts = [
    kept('rust'),
    'The Unicode tables of the library have the licence Unicode-3.0:',
    readFileSync(join(rustDocs, 'licenses/Unicode-3.0.txt'), 'utf8').trim(),
    'The crates of the library. Some are only for other systems:',
    standardLibraryTexts(readFileSync(join(rustDocs, 'COPYRIGHT-library.html'), 'utf8')),
  ]
  const list = [
    npm('electron', 'Electron'),
    { ...npm('@iconify-json/lucide', 'Lucide icons'), text: kept('lucide') },
    { name: 'Rust standard library', version: value('release'), licence: 'MIT OR Apache-2.0', text: rustTexts.join('\n\n'), url: 'https://www.rust-lang.org' },
    // Its scripts are in the installers.
    npm('electron-builder', 'electron-builder'),
    ...installerParts(system).map(({ file, ...part }) => ({ ...part, text: kept(file) })),
    ...crates(metadata, 'webstack').map((p) => ({
      name: p.name, version: p.version, licence: p.license, text: texts(dirname(p.manifest_path), p.license, p.links !== null) ?? kept(p.name), url: p.repository,
    })),
  ]
  checkTexts(list)
  writeFileSync(goal, JSON.stringify(list))
  return list
}
