// The file for a problem report (LOG-7). The user sees its content first,
// so `save` writes the same files that `prepare` returned.
import { readFile, writeFile } from 'node:fs/promises'
import { hostname, release, userInfo, version } from 'node:os'
import { app } from 'electron'
import type { DiagnosticsFile } from '@shared/diagnostics'
import { AppError } from '@shared/result'
import { systemProblems } from '@shared/system'
import { exactBuild, type InstalledBuilds } from '../catalog/installed'
import type { RuntimeManager } from '../catalog/runtimes'
import type { Certificates } from '../certs/certificates'
import { companionInfo } from '../companion/info'
import type { Core } from '../core'
import { startsAtLogin } from '../desktop/login-item'
import type { AppLog } from '../logs/app-log'
import type { Router } from '../runtime/router'
import type { CommandPath } from '../shims/command-path'
import type { Checks } from '../system/checks'
import type { System } from '../system/system'
import { cleanAll, cleaner } from './private'
import { publicSettings } from './settings'
import { zip } from './zip'

/** The last lines of the app log. */
const LINES = 2000

export interface DiagnosticsOptions extends Core {
  log: AppLog
  builds: InstalledBuilds
  router: Router
  system: System
  certs: Certificates
  runtimes: RuntimeManager
  commandPath: CommandPath
  checks: Checks
}

export class Diagnostics {
  private files: DiagnosticsFile[] = []

  constructor(private readonly o: DiagnosticsOptions) {}

  async prepare(): Promise<DiagnosticsFile[]> {
    const { projects, instances, settings, log } = this.o
    const home = app.getPath('home')
    const clean = cleaner({ home, user: userInfo().username, computer: hostname(), projects: projects.all(), instances: instances.all() })
    const json = (name: string, value: unknown): DiagnosticsFile => ({ name, text: `${JSON.stringify(cleanAll(value, clean), null, 2)}\n` })
    const [versions, checks, lines] = await Promise.all([this.versions(), this.checks(), lastLines(log.file)])
    this.files = [
      json('versions.json', versions),
      json('checks.json', checks),
      json('settings.json', publicSettings(settings.get())),
      { name: 'app.log', text: clean(lines) },
    ]
    return this.files
  }

  async save(file: string): Promise<void> {
    if (!this.files.length) throw new AppError('INVALID', 'There are no diagnostics to save.')
    await writeFile(file, zip(this.files)).catch((e: Error) => {
      throw new AppError('INVALID', e.message)
    })
  }

  private async versions(): Promise<unknown> {
    const { electron, chrome, node } = process.versions
    const companion = await companionInfo()
    return {
      made: new Date().toISOString(),
      webstack: app.getVersion(),
      companion: companion.version ?? companion.error,
      electron, chrome, node,
      system: { platform: process.platform, arch: process.arch, release: release(), version: version(), ...(process.platform === 'linux' && (await linux())) },
      catalog: this.o.runtimes.view().catalog,
      builds: this.o.builds.all().map((b) => `${b.package} ${exactBuild(b)}`),
    }
  }

  private async checks(): Promise<unknown> {
    const { system, certs, commandPath, checks, router, runtimes, settings } = this.o
    // One part that does not answer must not stop the others.
    const or = <T>(work: Promise<T>): Promise<T | { error: string }> => work.catch((e: Error) => ({ error: e.message }))
    const [state, trust, path, other] = await Promise.all([system.refresh(), or(certs.trustStatus()), or(commandPath.status()), checks.read()])
    const { sysdeps } = runtimes.view()
    const problems = systemProblems({
      system: state, sysdeps, router: router.status(), network: settings.get().network, leftovers: other.leftovers ?? [],
      trust: 'error' in trust ? null : trust,
      path: 'error' in path ? null : path,
    })
    return {
      problems,
      helper: state.helper,
      // The number is sufficient, because the names tell what the user works on.
      hosts: { ...state.hosts, missing: state.hosts.missing.length },
      router: router.status(),
      trust: 'error' in trust ? trust : { ca: trust.ca && { not_before: trust.ca.not_before, not_after: trust.ca.not_after }, stores: trust.stores },
      command_line: path,
      starts_at_login: startsAtLogin(),
      system_dependencies: sysdeps,
      ...other,
    }
  }
}

/** The distribution and the desktop. */
async function linux(): Promise<Record<string, string | undefined>> {
  const text = await readFile('/etc/os-release', 'utf8').catch(() => '')
  return {
    distribution: /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(text)?.[1],
    desktop: process.env['XDG_CURRENT_DESKTOP'],
    session: process.env['XDG_SESSION_TYPE'],
    appimage: process.env['APPIMAGE'] ? 'yes' : 'no',
  }
}

async function lastLines(file: string): Promise<string> {
  const read = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '')
  const [old, now] = await Promise.all([read(`${file}.1`), read(file)])
  // The last entry is empty, because the text ends with a new line.
  return `${old}${now}`.split('\n').slice(-LINES - 1).join('\n')
}
