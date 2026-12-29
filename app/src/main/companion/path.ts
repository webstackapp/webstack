import { join } from 'node:path'

/**
 * Path of the companion executable.
 * Packaged app: <resources>/bin/webstack[.exe] (electron-builder extraResources).
 * Development: app/resources/bin, filled by `pnpm companion:build`.
 * `WEBSTACK_COMPANION` replaces the path in development only.
 */
export function companionPath(opts: {
  packaged: boolean
  resourcesPath: string
  appPath: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
}): string {
  const other = opts.env['WEBSTACK_COMPANION']
  if (!opts.packaged && other) return other
  const exe = opts.platform === 'win32' ? 'webstack.exe' : 'webstack'
  const base = opts.packaged ? opts.resourcesPath : join(opts.appPath, 'resources')
  return join(base, 'bin', exe)
}
