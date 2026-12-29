import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tooNew } from './check-glibc.mjs'
import { arMember, sysrootEnv } from './linux-sysroot.mjs'

test('finds only the versions that are newer', () => {
  const objdump = `Version References:
  required from libgcc_s.so.1:
    0x09276060 0x00 05 GCC_99.0
  required from libc.so.6:
    0x069691b4 0x00 08 GLIBC_2.34
    0x069691b5 0x00 07 GLIBC_2.35
    0x09691a75 0x00 06 GLIBC_2.2.5
    0x069691b8 0x00 04 GLIBC_2.38
    0x069691b9 0x02 03 GLIBC_2.39
    0x069691c0 0x00 02 GLIBC_3.0`
  assert.deepEqual(tooNew(objdump, '2.35'), ['2.38', '2.39', '3.0'])
  assert.deepEqual(tooNew(objdump, '3.0'), [])
})

test('reads a file of an ar archive, also after a file of odd size', () => {
  const file = (name, text) => name.padEnd(48) + String(text.length).padEnd(10) + '`\n' + text + (text.length % 2 ? '\n' : '')
  const archive = Buffer.from('!<arch>\n' + file('debian-binary', '2.0') + file('data.tar.zst/', 'data'))
  assert.equal(arMember(archive, 'data.tar.zst').toString(), 'data')
  assert.throws(() => arMember(archive, 'data.tar.xz'), /not in the archive/)
})

test('keeps the flags that are already there', () => {
  const env = sysrootEnv('/s', { CFLAGS_x86_64_unknown_linux_gnu: '-O1', CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: '-g' })
  assert.equal(env.CFLAGS_x86_64_unknown_linux_gnu, '-O1 --sysroot=/s')
  assert.match(env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS, /^-g -Clink-arg=--sysroot=\/s -Clink-arg=-B\/s\//)
})
