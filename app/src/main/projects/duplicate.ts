// "Duplicate settings": a new project for a different folder, with the settings of a project (PRJ-46).
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DuplicateInput, Project } from '@shared/project'
import { AppError } from '@shared/result'
import { instanceTitle, type AttachInput, type Instance } from '@shared/service'
import type { DataFolder } from '../storage/data-folder'
import type { ProjectRegistry } from './registry'

export interface DuplicateOptions {
  data: DataFolder
  projects: ProjectRegistry
  instances: { get(id: string): Instance }
  services: { attach(project: string, input: AttachInput): Promise<unknown> }
}

/** The new project has the same settings, with its own ID, addresses, ports and empty databases. */
export async function duplicate({ data, projects, instances, services }: DuplicateOptions, id: string, input: DuplicateInput): Promise<Project> {
  const old = projects.get(id)
  const project = await projects.duplicate(id, input, (next) => copyFiles(data, old, next))
  for (const { instance } of old.services) {
    const from = instances.get(instance)
    try {
      await services.attach(project.id, { service: from.service, line: from.line, dedicated: from.project !== null })
    } catch (e) {
      throw new AppError('INVALID', `Webstack made the project "${project.name}", but cannot add ${instanceTitle(from)} to it: ${(e as Error).message}`)
    }
  }
  return projects.get(project.id)
}

/** The files that the user owns or added. The app makes the others again. */
async function copyFiles(data: DataFolder, old: Project, next: Project): Promise<void> {
  // A removed project with this ID can have left files on Windows.
  await rm(data.projectConfig(next.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  try {
    for (const { id } of next.php?.custom_extensions ?? []) {
      await cp(join(data.projectExtensions(old.id), id), join(data.projectExtensions(next.id), id), { recursive: true })
    }
    const paths: [string, string][] = [
      [old.root, next.root],
      [data.projectConfig(old.id), data.projectConfig(next.id)],
      [data.projectRun(old.id), data.projectRun(next.id)],
      [data.projectLogs(old.id), data.projectLogs(next.id)],
    ]
    const [from, to] = [data.projectUserConfig(old.id), data.projectUserConfig(next.id)]
    for (const folder of ['nginx', 'apache', 'php']) {
      // A project that did not start yet has no files.
      const names = await readdir(join(from, folder)).catch(() => [])
      await mkdir(join(to, folder), { recursive: true, mode: 0o700 })
      // `manual.<time>.conf` is an old file of the user (WEB-32).
      for (const name of names.filter((n) => /\.(conf|ini)$/.test(n) && !/^manual\..+\.conf$/.test(n))) {
        const text = await readFile(join(from, folder, name), 'utf8')
        await writeFile(join(to, folder, name), movePaths(text, paths), { mode: 0o600 })
      }
    }
  } catch (e) {
    await rm(data.projectConfig(next.id), { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

/** Replaces the folders of the old project. The config files have slashes on Windows too. */
export function movePaths(text: string, paths: [from: string, to: string][]): string {
  const slash = (p: string): string => p.replaceAll('\\', '/')
  const all = new Map(paths.flatMap(([from, to]) => [[from, to], [slash(from), slash(to)]] as const))
  const longestFirst = [...all.keys()].sort((a, b) => b.length - a.length)
  // `/sites/shop` must not change `/sites/shop-2`.
  const pattern = new RegExp(`(?:${longestFirst.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w.-])`, 'g')
  return text.replace(pattern, (found) => all.get(found)!)
}
