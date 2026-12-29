import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { checkTexts, crates, installerParts, licenceFiles, librarySources, standardLibraryTexts } from './licences.mjs'

test('the MIT text is sufficient if the user can choose', () => {
  const names = ['Cargo.toml', 'LICENSE-APACHE', 'LICENSE-MIT', 'src']
  assert.deepEqual(licenceFiles(names, 'MIT OR Apache-2.0'), ['LICENSE-MIT'])
  assert.deepEqual(licenceFiles(names, 'MIT/Apache-2.0'), ['LICENSE-MIT'])
  assert.deepEqual(licenceFiles(names, 'MIT AND Apache-2.0'), ['LICENSE-APACHE', 'LICENSE-MIT'])
  assert.deepEqual(licenceFiles(['LICENCE.md', 'NOTICE'], 'Apache-2.0 OR ISC'), ['LICENCE.md', 'NOTICE'])
})

test('a C library: no GPL text that does not apply to it', () => {
  assert.deepEqual(librarySources(['COPYING', 'LICENSE', 'lib.c']), ['LICENSE'])
  assert.deepEqual(librarySources(['COPYING', 'COPYING.0BSD', 'COPYING.GPLv2']), ['COPYING', 'COPYING.0BSD'])
})

test('only the crates that are a part of the program', () => {
  const crate = (id, kind = 'lib', source = 'registry') => ({ id, name: id, source, targets: [{ kind: [kind] }] })
  const node = (id, deps = {}) => ({ id, deps: Object.entries(deps).map(([pkg, kind]) => ({ pkg, dep_kinds: [{ kind }] })) })
  const metadata = {
    packages: [crate('app', 'bin', null), crate('own', 'lib', null), crate('a'), crate('b'), crate('macro', 'proc-macro'), crate('cc'), crate('mock')],
    resolve: { nodes: [node('app', { own: null, macro: null, cc: 'build', mock: 'dev' }), node('own', { a: null }), node('a', { b: null }), node('b', { a: null }), node('macro'), node('cc'), node('mock')] },
  }
  assert.deepEqual(crates(metadata, 'app').map((p) => p.name).sort(), ['a', 'b'])
})

test('the build stops if a licence text is missing', () => {
  checkTexts([{ name: 'a', text: 'MIT License' }])
  assert.throws(() => checkTexts([{ name: 'a', text: 'MIT License' }, { name: 'b', text: null }]), /No licence text for b\./)
})

test('the crates of the Rust standard library, with the same text only one time', () => {
  const crate = (name, licence, files) =>
    `<h3>📦 ${name}</h3>\n<p><b>License:</b> ${licence}</p>\n${files.map(([file, text]) => `<summary><code>${file}</code></summary>\n<pre>\n${text}\n</pre>`).join('\n')}`
  const html = [
    '<h1>Copyright notices</h1>',
    crate('a-1.0.0', 'MIT OR Apache-2.0', [['LICENSE-APACHE', 'Apache'], ['LICENSE-MIT', 'MIT &#34;text&#34; &lt;x&gt;']]),
    crate('b-2.0.0', 'MIT', [['LICENSE', 'MIT &#34;text&#34; &lt;x&gt;']]),
    crate('c-3.0.0', 'MIT', []),
  ].join('\n')
  assert.equal(standardLibraryTexts(html), 'a-1.0.0: MIT OR Apache-2.0\nb-2.0.0: MIT\n\nMIT "text" <x>\n\n---\n\nc-3.0.0: MIT')
  assert.throws(() => standardLibraryTexts('<h1>Copyright notices</h1>'), /new format/)
})

test('each part of the installers has its licence text', () => {
  const files = (target) => installerParts(target).map((p) => p.file)
  assert.deepEqual(files('aarch64-apple-darwin'), [])
  assert.deepEqual(files('x86_64-unknown-linux-gnu'), ['appimage-runtime', 'libnotify'])
  assert.equal(files('x86_64-pc-windows-msvc').length, 5)
  for (const file of [...files('x86_64-unknown-linux-gnu'), ...files('x86_64-pc-windows-msvc')]) {
    assert.ok(existsSync(new URL(`licences/${file}.txt`, import.meta.url)), file)
  }
})
