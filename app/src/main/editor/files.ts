// The files of the config editor (EDT-1). The editor window names a file by
// its ID, so it cannot reach other files.
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isConfigFile, isGenerated, isServiceFile, SERVICE_FILES, type ConfigFileId, type ConfigFileView, type ConfigSaved, type ProjectFileId, type ServerType, type ServiceFileId } from '@shared/config-file'
import { AppError } from '@shared/result'
import { instanceName } from '@shared/service'
import type { ProjectRegistry } from '../projects/registry'
import type { ProjectRunner } from '../runtime/runner'
import { createUserFiles } from '../runtime/user-files'
import type { Services } from '../services/services'
import type { InstanceStore } from '../services/store'
import type { DataFolder } from '../storage/data-folder'
import { writeFileAtomic } from '../storage/json-file'

export interface ConfigFilesOptions {
  data: DataFolder
  projects: ProjectRegistry
  runner: Pick<ProjectRunner, 'preview' | 'validate'>
  instances: InstanceStore
  services: Pick<Services, 'userFile' | 'checkFile'>
}

export class ConfigFiles {
  constructor(private readonly o: ConfigFilesOptions) {}

  async read(id: string, file: ConfigFileId): Promise<ConfigFileView> {
    if (isServiceFile(file)) {
      const path = await this.serviceFile(id, file)
      // Also after a change with a different editor.
      await this.o.services.checkFile(id)
      return { owner: instanceName(this.o.instances.get(id)), path, text: await readText(path), valid: null, manual: false }
    }
    const project = this.project(id, file)
    const base = { owner: project.name, manual: project.server.manual }
    if (isGenerated(file)) {
      const { generated } = await this.o.runner.preview(id)
      return { ...base, path: generated.file, text: generated.text, valid: null }
    }
    const path = await this.userFile(id, file)
    const valid = await readFile(join(this.o.data.projectValidConfig(id), file), 'utf8').catch(() => null)
    return { ...base, path, text: await readText(path), valid }
  }

  /**
   * Writes the file if it still has the content `base`, and checks the config
   * (EDT-4, EDT-8). There is no check for a service. It reads the file when it
   * starts.
   */
  async save(id: string, file: ConfigFileId, text: string, base: string): Promise<ConfigSaved> {
    if (!isServiceFile(file)) this.project(id, file)
    if (isGenerated(file)) throw new AppError('INVALID', 'Webstack generates this file.')
    const path = isServiceFile(file) ? await this.serviceFile(id, file) : await this.userFile(id, file)
    if ((await readText(path)) !== base) throw new AppError('CHANGED', 'The file changed on disk.')
    // The file can be a link to a file in a different folder. The link stays.
    const target = await realpath(path)
    await writeFileAtomic(target, text, (await stat(target)).mode & 0o777)
    if (isServiceFile(file)) {
      await this.o.services.checkFile(id)
      return { error: null, problem: null }
    }
    try {
      return { error: await this.o.runner.validate(id), problem: null }
    } catch (e) {
      // The file is saved. For example, the server is not installed.
      if (e instanceof AppError) return { error: null, problem: e.message }
      throw e
    }
  }

  /** What a new manual file has now, to compare (EDT-6). */
  async compare(id: string): Promise<string> {
    const { manual } = await this.o.runner.preview(id)
    if (!manual) throw new AppError('INVALID', 'The project uses the generated config.')
    return manual.text
  }

  /** Absolute path of a file that exists. */
  async path(id: string, file: ConfigFileId): Promise<string> {
    if (isServiceFile(file)) return this.serviceFile(id, file)
    this.project(id, file)
    return isGenerated(file) ? (await this.o.runner.preview(id)).generated.file : this.userFile(id, file)
  }

  private project(id: string, file: unknown) {
    const project = this.o.projects.get(id)
    const type = isConfigFile(file) ? dirname(file) : null
    if (!type || (isGenerated(file as ProjectFileId) && type !== project.server.type)) {
      throw new AppError('NOT_FOUND', `The project has no config file "${String(file)}".`)
    }
    return project
  }

  private async serviceFile(id: string, file: ServiceFileId): Promise<string> {
    const i = this.o.instances.get(id)
    if (SERVICE_FILES[i.service] !== file) throw new AppError('NOT_FOUND', `${instanceName(i)} has no config file "${file}".`)
    return this.o.services.userFile(id)
  }

  private async userFile(id: string, file: ProjectFileId): Promise<string> {
    const dir = this.o.data.projectUserConfig(id)
    const type = dirname(file)
    await createUserFiles(dir, type === 'php' ? this.o.projects.get(id).server.type : (type as ServerType))
    const path = join(dir, file)
    if (!(await stat(path).then((s) => s.isFile(), () => false))) throw new AppError('NOT_FOUND', `The file "${path}" does not exist.`)
    return path
  }
}

/** Refuses a file that a save would damage. */
async function readText(path: string): Promise<string> {
  const bytes = await readFile(path)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new AppError('INVALID', `The file "${path}" is not UTF-8 text. Use a different editor for it.`)
  }
}
