import { describe, expect, it } from 'vitest'
import { pathInside } from '@shared/paths'
import { isEol, phpLines } from '@shared/php-lines'
import { projectUrl, projectUrls } from '@shared/urls'

describe('projectUrl', () => {
  const standard = { http_port: 80, https_port: 443 }
  it('uses the scheme of the HTTPS setting', () => {
    expect(projectUrl({ https: 'redirect' }, 'shop.test', standard)).toBe('https://shop.test/')
    expect(projectUrl({ https: 'both' }, 'shop.test', standard)).toBe('https://shop.test/')
    expect(projectUrl({ https: 'off' }, 'shop.test', standard)).toBe('http://shop.test/')
  })
  it('has the port when it is not the standard port (WEB-3)', () => {
    const high = { http_port: 8080, https_port: 8443 }
    expect(projectUrls({ https: 'redirect', hostnames: ['a.test', 'b.test'] }, high)).toEqual(['https://a.test:8443/', 'https://b.test:8443/'])
    expect(projectUrl({ https: 'off' }, 'a.test', high)).toBe('http://a.test:8080/')
  })
})

describe('pathInside', () => {
  it.each([
    ['/sites/shop', '/sites/shop/public', 'public'],
    ['/sites/shop', '/sites/shop/a/b/', 'a/b'],
    ['/sites/shop', '/sites/shop', ''],
    ['/sites/shop', '/sites/shop2', null],
    ['/sites/shop', '/sites', null],
    ['/sites/shop', '/sites/Shop/public', null],
    ['/sites/a\\b', '/sites/a/b/c', null],
    ['C:\\sites\\shop', 'c:\\Sites\\shop\\web\\public', 'web/public'],
    ['C:\\sites\\shop', 'D:\\sites\\shop\\web', null],
  ])('%s, %s', (root, path, expected) => expect(pathInside(root, path)).toBe(expected))
})

describe('phpLines', () => {
  it('starts at 7.2 on Linux and 7.0 on other systems (PHP-1)', () => {
    expect(phpLines('linux').at(-1)?.line).toBe('7.2')
    expect(phpLines('darwin').at(-1)?.line).toBe('7.0')
  })
  it('marks a line after its last day', () => {
    expect(isEol('2026-12-31', new Date('2026-12-31T12:00:00Z'))).toBe(false)
    expect(isEol('2026-12-31', new Date('2027-01-01T12:00:00Z'))).toBe(true)
  })
})
