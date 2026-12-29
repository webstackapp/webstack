// Puts the folder of the shims on the `PATH` of new terminals (CLI-10).
// The companion changes the profiles or the registry.
import { AppError } from '@shared/result'
import type { PathStatus } from '@shared/rpc/PathStatus'
import type { Companion } from '../runtime/runner'
import type { SettingsStore } from '../storage/settings'
import { explain } from '../system/system'
import { shimNames } from './index-file'
import type { Shims } from './shims'

export interface CommandPathOptions {
  companion: Pick<Companion, 'call'>
  settings: Pick<SettingsStore, 'get'>
  shims: Pick<Shims, 'update'>
  /** The program of the app, if a Linux package installed it. */
  app?: string | null
}

/** The other forms of the app can move, and an AppImage runs from a temporary folder. */
export const packageProgram = (packaged: boolean): string | null =>
  process.platform === 'linux' && packaged && !process.env['APPIMAGE'] ? process.execPath : null

export class CommandPath {
  constructor(private readonly o: CommandPathOptions) {}

  /** Starts the shell of the user, so it can need some seconds. */
  status(): Promise<PathStatus> {
    return this.call('path.status', { commands: ['webstack', ...shimNames(this.o.settings.get().shims)], ...this.app() })
  }

  async install(): Promise<void> {
    // The profiles use the folder only if it is there.
    await this.o.shims.update()
    await this.call('path.install', this.app())
  }

  async remove(): Promise<void> {
    await this.call('path.remove')
  }

  private app(): { app?: string } {
    return this.o.app ? { app: this.o.app } : {}
  }

  private call<T>(method: string, params?: unknown): Promise<T> {
    return this.o.companion.call<T>(method, params).catch((e: Error) => {
      throw new AppError('COMPANION', explain(e))
    })
  }
}
