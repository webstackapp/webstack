import { describe, expect, it } from 'vitest'
import { checkHostname, hostnameWarnings } from '@shared/hostname'

describe('checkHostname', () => {
  it.each([
    ['shop.test', 'shop.test'],
    [' Shop.TEST ', 'shop.test'],
    ['a.b-c.localhost', 'a.b-c.localhost'],
    ['xn--caf-dma.test', 'xn--caf-dma.test'],
    ['café.test', 'xn--caf-dma.test'],
  ])('accepts %s', (input, hostname) => expect(checkHostname(input)).toEqual({ ok: true, hostname }))

  it.each(['', '*.shop.test', 'a b.test', '-a.test', 'a-.test', 'a..test', 'a_b.test', 'shop.test/x', 'shop.test:80', 'u@shop.test',
    '127.0.0.1', '1.2', '[::1]', 'localhost', `${'a'.repeat(64)}.test`, 'a.test\n127.0.0.1 b.test', 'a;b.test', 'a{b.test', '%0a.test'])(
    'refuses %j', (input) => expect(checkHostname(input).ok).toBe(false))
})

describe('hostnameWarnings', () => {
  it.each([
    ['shop.test', []],
    ['shop.localhost', []],
    ['shop', []],
    ['shop.home.arpa', []],
    ['shop.local', ['local-tld']],
    ['shop.dev', ['https-only-tld', 'public-domain']],
    ['www.example.com', ['public-domain']],
  ])('%s', (h, w) => expect(hostnameWarnings(h)).toEqual(w))
})
