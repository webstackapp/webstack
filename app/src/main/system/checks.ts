// The checks that change nothing on the system: programs of the user, and
// servers of an earlier run (LOG-6).
import { AppError } from '@shared/result'
import type { SystemChecks } from '@shared/diagnostics'
import type { Leftover } from '@shared/rpc/Leftover'
import type { LeftoversResult } from '@shared/rpc/LeftoversResult'
import type { ExternalApps } from '../apps/apps'
import type { InstalledBuilds } from '../catalog/installed'
import type { Git } from '../git/git'
import type { Companion } from '../runtime/runner'

export interface ChecksOptions {
  apps: Pick<ExternalApps, 'check'>
  git: Pick<Git, 'program' | 'version'>
  builds: Pick<InstalledBuilds, 'servers'>
  companion: Pick<Companion, 'call'>
}

export class Checks {
  constructor(private readonly o: ChecksOptions) {}

  async read(): Promise<SystemChecks> {
    const [git, apps, leftovers] = await Promise.all([this.git(), this.o.apps.check(), this.leftovers().catch(() => null)])
    return { git, ...apps, leftovers }
  }

  async stopLeftovers(): Promise<void> {
    const left = await this.leftovers('proc.stop-leftovers')
    if (left.length) throw new AppError('COMPANION', `These programs did not stop: ${left.map((p) => `${p.program} (process ${p.pid})`).join(', ')}.`)
  }

  private async git(): Promise<SystemChecks['git']> {
    const path = await this.o.git.program()
    // A program that does not answer is not a Git that the app can use.
    const version = path && (await this.o.git.version().catch(() => null))
    return version ? { path, version } : null
  }

  async leftovers(method: 'proc.leftovers' | 'proc.stop-leftovers' = 'proc.leftovers'): Promise<Leftover[]> {
    return (await this.o.companion.call<LeftoversResult>(method, { programs: this.o.builds.servers() })).processes
  }
}
