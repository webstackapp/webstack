import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { AppError } from '@shared/result'
import { SETTINGS_SCHEMA, settingsSchema, type Settings, type SettingsPatch } from '@shared/settings'
import type { DataFolder } from './data-folder'
import { readJson, writeJson } from './json-file'

export class SettingsStore extends EventEmitter<{ change: [Settings] }> {
  /** A change starts from the result of the one before it, so none is lost. */
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly data: DataFolder,
    private current: Settings,
  ) {
    super()
  }

  static async open(data: DataFolder): Promise<SettingsStore> {
    const found = await readJson(data.settings, {
      schema: settingsSchema,
      version: SETTINGS_SCHEMA,
      migrations: {},
      backups: data.backups,
    })
    return new SettingsStore(data, found ?? settingsSchema.parse({ schema: SETTINGS_SCHEMA }))
  }

  get(): Settings {
    return this.current
  }

  update(patch: SettingsPatch): Promise<Settings> {
    const change = this.queue.then(() => this.write(patch))
    this.queue = change.catch(() => undefined)
    return change
  }

  private async write(patch: SettingsPatch): Promise<Settings> {
    const next = settingsSchema.safeParse({
      schema: SETTINGS_SCHEMA,
      general: { ...this.current.general, ...patch.general },
      apps: { ...this.current.apps, ...patch.apps },
      notifications: { ...this.current.notifications, ...patch.notifications },
      defaults: { ...this.current.defaults, ...patch.defaults },
      network: { ...this.current.network, ...patch.network },
      logs: { ...this.current.logs, ...patch.logs },
      shims: { ...this.current.shims, ...patch.shims },
    })
    if (!next.success) throw new AppError('INVALID', z.prettifyError(next.error))
    await writeJson(this.data.settings, next.data)
    this.current = next.data
    this.emit('change', next.data)
    return next.data
  }
}
