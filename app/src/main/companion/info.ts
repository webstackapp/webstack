import { app } from 'electron'
import type { CompanionInfo } from '@shared/ipc'
import { CompanionClient } from './client'
import { companionPath } from './path'

/** Wait before the companion starts again after a crash. */
const RESTART_MS = 1000

let client: CompanionClient | null = null
let quitting = false
let start: () => void = () => undefined
let hello: Promise<CompanionInfo> | null = null

export function companionExe(): string {
  return companionPath({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform: process.platform,
    env: process.env,
  })
}

/** The client of the supervisor. Add the listeners before `startCompanion`, or they miss `ready`. */
export function createCompanion(data: string): CompanionClient {
  const path = companionExe()
  const c = new CompanionClient(path, ['supervise', '--data', data])
  client = c
  start = () => {
    c.start()
    hello = c
      .hello(app.getVersion())
      .then((r): CompanionInfo => ({ path, version: `webstack ${r.companion_version}`, error: null }))
      .catch((e: Error): CompanionInfo => ({ path, version: null, error: e.message }))
  }
  c.on('log', (line: string) => console.log(`[companion] ${line}`))
  c.on('exit', () => {
    if (!quitting) setTimeout(() => !quitting && start(), RESTART_MS)
  })
  return c
}

/** Starts the supervisor and runs `hello` (architecture.md 6.1). */
export function startCompanion(): void {
  start()
}

/** The result comes when all servers have stopped. */
export async function stopCompanion(): Promise<void> {
  quitting = true
  await client?.stop()
}

export function companionInfo(): Promise<CompanionInfo> {
  return hello ?? Promise.resolve({ path: companionExe(), version: null, error: 'companion not started' })
}
