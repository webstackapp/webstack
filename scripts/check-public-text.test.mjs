import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkLine, ghTexts, parseTerms } from './check-public-text.mjs'

const script = fileURLToPath(new URL('check-public-text.mjs', import.meta.url))
// The samples are built from parts, so that this file passes the check.
const mail = ['jane.doe', 'mail.com'].join('@')
const home = ['', 'Users', 'jane', 'Sites'].join('/')
const link = ['https://claude.ai', 'code', 'session_x'].join('/')
const terms = parseTerms('red-laptop, blue-server')

test('finds personal information', () => {
  assert.deepEqual(checkLine(`mail ${mail}`), ['email address'])
  assert.deepEqual(checkLine(`"root": "${home}"`), ['home folder path'])
  assert.deepEqual(checkLine(['C:', 'Users', 'jane'].join('\\')), ['home folder path'])
  assert.deepEqual(checkLine(`Session: ${link}`), ['private project or session link'])
  assert.deepEqual(checkLine(`_${'Requested'} by **Jane**_`), ['"Requested by" line'])
  assert.deepEqual(checkLine('Tested on Red-Laptop.', terms), ['private term'])
})

test('accepts neutral text', () => {
  for (const line of [
    '/Users/dev/Sites/shop and C:\\Users\\<name>\\Sites',
    "import HomeScreen from './screens/home/HomeScreen.vue'",
    'actions/checkout@v7.0.1, electron@45.8.2, icon@2x.png',
    'Co-Authored-By: Claude <noreply@anthropic.com>',
    '1+name@users.noreply.github.com, me@example.com, git@github.com:me/shop.git',
    'https://claude.ai/code',
    'infrared-laptops',
  ]) {
    assert.deepEqual(checkLine(line, terms), [], line)
  }
})

test('reads the text of gh commands that write', () => {
  const files = { 'b.md': 'from file', 'b.json': '{"title":"t","body":"one\\ntwo"}', '-': 'from stdin' }
  const texts = (...args) => ghTexts(args, (path) => files[path])
  assert.ok(texts('api', 'repos/o/r/issues', '-f', 'title=a=b', '-F', 'body=@b.md').includes('from file'))
  assert.ok(texts('api', 'repos/o/r/issues', '-ftitle=a=b').includes('a=b'))
  assert.ok(texts('api', '-X', 'PATCH', 'x', '--input', 'b.json').includes('one\ntwo'))
  assert.ok(texts('api', 'x', '--input=-').includes('from stdin'))
  assert.ok(texts('issue', 'create', '--title', 'hello', '-F', 'b.md').includes('from file'))
  assert.ok(texts('pr', 'edit', '1', '--body=text').includes('text'))
  const content = Buffer.from('file text').toString('base64')
  assert.ok(texts('api', '-XPUT', 'x', '-f', `content=${content}`).includes('file text'))
  assert.deepEqual(texts('api', '-X', 'GET', 'search/code', '-f', 'q=hello'), [])
  assert.deepEqual(texts('api', 'repos/o/r'), [])
  assert.deepEqual(texts('issue', 'list', '--search', 'hello'), [])
})

test('checks the commits of a push', () => {
  const dir = mkdtempSync(join(tmpdir(), 'public-text-'))
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const commit = (file, text, message) => {
    writeFileSync(join(dir, file), text)
    git('add', '.')
    git('commit', '-q', '-m', message)
  }
  const push = (ref = 'refs/heads/topic') =>
    spawnSync(process.execPath, [script, 'push', 'origin'], {
      cwd: dir,
      encoding: 'utf8',
      input: `refs/heads/x ${git('rev-parse', 'HEAD')} ${ref} ${'0'.repeat(40)}\n`,
      env: { ...process.env, PRIVATE_TERMS: 'red-laptop' },
    })
  git('init', '-q')
  git('config', 'user.name', 'Dev')
  git('config', 'user.email', 'dev@example.com')

  commit('a.txt', 'neutral\n', 'Add a file')
  assert.equal(push().status, 0)
  assert.match(push('refs/heads/red-laptop').stderr, /branch or tag name/)

  commit('a.txt', `neutral\n${home}\n`, 'Change a file')
  const result = push()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /a\.txt:2: home folder path/)
  assert.ok(!result.stderr.includes('jane'))

  // Commits that the remote already has are not checked again.
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  commit('b.txt', 'neutral\n', 'Fix it on red-laptop')
  assert.match(push().stderr, /message, line 1: private term/)
  git('commit', '-q', '--amend', '-m', 'Fix it', '--author', `Dev <${mail}>`)
  assert.match(push().stderr, /author or committer, line 1: email address/)
  git('commit', '-q', '--amend', '--reset-author', '--no-edit')
  assert.equal(push().status, 0)
})
