import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { companionPath } from '../../src/main/companion/path'

describe('companionPath', () => {
  it('uses the resources folder in a packaged app', () => {
    expect(companionPath({ packaged: true, resourcesPath: '/r', appPath: '/a', platform: 'linux', env: {} })).toBe(
      join('/r', 'bin', 'webstack'),
    )
  })
  it('adds .exe on Windows', () => {
    expect(companionPath({ packaged: true, resourcesPath: 'C:/r', appPath: 'C:/a', platform: 'win32', env: {} })).toBe(
      join('C:/r', 'bin', 'webstack.exe'),
    )
  })
  it('uses app/resources in development', () => {
    expect(companionPath({ packaged: false, resourcesPath: '/r', appPath: '/a', platform: 'darwin', env: {} })).toBe(
      join('/a', 'resources', 'bin', 'webstack'),
    )
  })
  it('accepts another companion only in development', () => {
    const opts = { resourcesPath: '/r', appPath: '/a', platform: 'linux' as const, env: { WEBSTACK_COMPANION: '/x/webstack' } }
    expect(companionPath({ ...opts, packaged: false })).toBe('/x/webstack')
    expect(companionPath({ ...opts, packaged: true })).toBe(join('/r', 'bin', 'webstack'))
  })
})
