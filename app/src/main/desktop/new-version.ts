// Tells the user one time about a new version of the app (UPD-1).
import type { AppRelease } from '@shared/runtimes'
import type { SettingsStore } from '../storage/settings'
import type { Notices } from './notices'

export class NewVersion {
  /** The settings can need a moment to have it. */
  private told: string | null = null

  constructor(
    private readonly settings: SettingsStore,
    private readonly notices: Pick<Notices, 'release'>,
  ) {}

  /** The newer version of the catalog, or null. */
  found(release: AppRelease | null): void {
    const { check_updates, update_told, update_closed } = this.settings.get().general
    if (!release || !check_updates || [this.told, update_told, update_closed].includes(release.version)) return
    this.told = release.version
    this.notices.release(release.version)
    // Also without a notification: the window shows the version.
    void this.settings.update({ general: { update_told: release.version } }).catch(() => undefined)
  }
}
