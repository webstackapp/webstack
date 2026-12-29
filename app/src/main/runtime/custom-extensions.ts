// The compiled extensions that the user adds to a project (PHP-12).
// The app keeps a copy of each file, and accepts it only if PHP loads it.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { CustomExtension, Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { ProcRunResult } from '@shared/rpc/ProcRunResult'
import { uniqueId } from '@shared/slug'
import type { Builds } from '../builds'
import type { PhpBuild } from '../config/php'
import { phpLoadErrors } from '../config/user-files'
import type { ProjectRegistry } from '../projects/registry'
import type { DataFolder } from '../storage/data-folder'
import type { MailBlock } from './blocked-mail'
import { baseEnv } from './env'
import { makeFolders } from './files'
import { phpCheck, phpFiles, serverEnv } from './plan'
import type { Companion } from './runner'

export interface CustomExtensionsOptions {
  companion: Pick<Companion, 'call'>
  data: DataFolder
  projects: ProjectRegistry
  builds: Builds
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

/** The last line of the output has the names of all extensions. */
const LIST = 'echo "\\n", implode(",", array_merge(get_loaded_extensions(), get_loaded_extensions(true)));'

/** The check of an extension sends no mail: this command cannot start. */
const NO_MAIL: MailBlock = { exe: '', mark: '' }

export class CustomExtensions {
  private readonly platform: NodeJS.Platform
  private readonly env: Record<string, string>
  /** Changes run one after the other. */
  private queue: Promise<unknown> = Promise.resolve()
  private checks = 0

  constructor(private readonly o: CustomExtensionsOptions) {
    this.platform = o.platform ?? process.platform
    this.env = baseEnv(o.env ?? process.env, this.platform)
  }

  /**
   * Copies an extension into the data folder and turns it on. On Windows,
   * `files` can also have the DLL files that the extension needs. A file with
   * the same name for the same PHP line is replaced.
   */
  add(project: string, files: string[]): Promise<void> {
    return this.exclusive(async () => {
      const { data, projects } = this.o
      const { php } = projects.get(project)
      if (!php) throw new AppError('INVALID', 'The project does not use PHP.')
      const main = mainFile(files, this.platform)
      const file = basename(main).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[.-]/, '_').replace(/\.(so|dll)$/i, (s) => s.toLowerCase())
      const all = data.projectExtensions(project)
      // A folder can stay on Windows while a program uses its files.
      const used = new Set([...php.custom_extensions.map((e) => e.id), ...(await folders(all))])
      const id = uniqueId(file.replace(/\.\w+$/, ''), used, 24)
      const dir = join(all, id)
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const content = await read(main)
        // A new file, and not a copy with its attributes: macOS does not load a file with the quarantine attribute.
        await writeFile(join(dir, file), content, { mode: 0o700 })
        for (const path of files.filter((f) => f !== main)) await writeFile(join(dir, basename(path)), await read(path), { mode: 0o700 })

        const others = php.custom_extensions.filter((e) => e.file !== file || e.line !== php.line)
        const types = content.includes('zend_extension_entry') ? (['zend', 'php'] as const) : (['php', 'zend'] as const)
        const entry = (type: CustomExtension['type']): CustomExtension => ({ id, file, type, line: php.line, on: true })
        const problem = await this.problem(project, others, entry(types[0]))
        // Some files are an extension of the other type. If not, the first message is the correct one.
        if (problem !== null && (await this.problem(project, others, entry(types[1]))) !== null) throw new AppError('INVALID', problem)
        await projects.setCustomExtensions(project, [...others, entry(types[problem === null ? 0 : 1])])
      } catch (e) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
        throw e
      }
    })
  }

  switch(project: string, id: string, on: boolean): Promise<void> {
    return this.exclusive(async () => {
      const { list, entry } = this.find(project, id)
      const next = { ...entry, on }
      if (on) {
        const { line } = this.o.projects.get(project).php!
        if (entry.line !== line) throw new AppError('INVALID', `${entry.file} is for PHP ${entry.line}. Add a file that is compiled for PHP ${line}.`)
        const problem = await this.problem(project, list.filter((e) => e !== entry), next)
        if (problem !== null) throw new AppError('INVALID', problem)
      }
      await this.o.projects.setCustomExtensions(project, list.map((e) => (e === entry ? next : e)))
    })
  }

  remove(project: string, id: string): Promise<void> {
    return this.exclusive(async () => {
      const { list, entry } = this.find(project, id)
      await this.o.projects.setCustomExtensions(project, list.filter((e) => e !== entry))
    })
  }

  /** Deletes the files that no extension uses. Windows can do it only after PHP has ended. */
  clean(project: string): Promise<void> {
    return this.exclusive(async () => {
      const dir = this.o.data.projectExtensions(project)
      const used = new Set(this.o.projects.get(project).php?.custom_extensions.map((e) => e.id))
      for (const name of await folders(dir)) {
        if (!used.has(name)) await rm(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
      }
    })
  }

  private find(project: string, id: string): { list: CustomExtension[]; entry: CustomExtension } {
    const list = this.o.projects.get(project).php?.custom_extensions ?? []
    const entry = list.find((e) => e.id === id)
    if (!entry) throw new AppError('NOT_FOUND', `The project has no extension "${id}".`)
    return { list, entry }
  }

  /** Runs PHP with and without the extension. Returns why PHP does not load it, or null. */
  private async problem(id: string, others: CustomExtension[], entry: CustomExtension): Promise<string | null> {
    const project = this.o.projects.get(id)
    const php = project.php!
    const build = this.o.builds.php(php.line, php.build)
    if (!build) throw new AppError('BUILD_MISSING', `PHP ${php.build ?? php.line} is not installed. Install it first, so that Webstack can check the file.`)
    const run = (custom_extensions: CustomExtension[]): Promise<ProcRunResult> => this.run({ ...project, php: { ...php, custom_extensions } }, build)
    const [before, after] = await Promise.all([run(others), run([...others, entry])])
    // The user can have other extensions that do not load.
    const known = phpLoadErrors(before.stderr)
    const errors = phpLoadErrors(after.stderr).filter((m) => !known.includes(m))
    if (errors.length) return [...errors, hint(errors.join('\n'), this.platform)].filter(Boolean).join('\n')
    if (after.timed_out) return `PHP does not start in time with ${entry.file}.`
    if (after.exit_code !== 0) {
      const text = after.stderr.trim()
      return `PHP stops at its start with ${entry.file}${after.exit_code === null ? '' : ` (exit code ${after.exit_code})`}.${text ? `\n${text}` : ''}`
    }
    return names(after).length > names(before).length ? null : `PHP does not load ${entry.file}, and does not say why.`
  }

  private async run(project: Project, build: PhpBuild): Promise<ProcRunResult> {
    const { data, companion } = this.o
    const [configDir, runDir, logDir] = [data.projectConfig(project.id), data.projectRun(project.id), data.projectLogs(project.id)]
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const own = phpFiles(
      { project, platform: this.platform, configDir, userDir: data.projectUserConfig(project.id), runDir, logDir, cafile: null, mail: NO_MAIL, timezone, env: this.env },
      build,
    )
    await makeFolders(runDir, logDir)
    const ini = join(runDir, `check-${++this.checks}.ini`)
    await writeFile(ini, own.files[own.cliIni]!, { mode: 0o600 })
    try {
      return await companion.call<ProcRunResult>('proc.run', phpCheck(build, ini, LIST, runDir, serverEnv(own)))
    } catch (e) {
      throw new AppError('COMPANION', (e as Error).message)
    } finally {
      await rm(ini, { force: true })
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.catch(() => undefined)
    return run
  }
}

/** On Windows, the names of PHP extensions start with `php_`, and those of their libraries do not. */
function mainFile(files: string[], platform: NodeJS.Platform): string {
  const windows = platform === 'win32'
  const ending = windows ? '.dll' : '.so'
  if (files.length === 0 || files.some((f) => !f.toLowerCase().endsWith(ending))) throw new AppError('INVALID', `A PHP extension for this system is a file that ends with "${ending}".`)
  const [main, second] = files.length === 1 ? files : files.filter((f) => /^php_/i.test(basename(f)))
  if (!main || second) {
    throw new AppError('INVALID', windows ? 'Select one PHP extension, with only the DLL files that it needs. The name of the extension starts with "php_".' : 'Select one file.')
  }
  return main
}

/** What usually helps. PHP does not say it. */
function hint(error: string, platform: NodeJS.Platform): string | null {
  if (platform === 'linux' && /GLIBC(XX)?_|CXXABI_/.test(error)) return 'The file was compiled on a system that is too new. Compile it on Ubuntu 22.04 or Debian 12.'
  if (platform === 'win32' && error.includes('does not load:')) return 'If the extension needs more DLL files, select them together with it.'
  return null
}

const names = (r: ProcRunResult): string[] => r.stdout.trimEnd().split('\n').at(-1)!.split(',')

async function read(path: string): Promise<Buffer> {
  try {
    if (!(await stat(path)).isFile()) throw new Error('it is not a file')
    return await readFile(path)
  } catch (e) {
    throw new AppError('NOT_FOUND', `Webstack cannot read "${path}": ${(e as Error).message}`)
  }
}

const folders = (dir: string): Promise<string[]> => readdir(dir).catch(() => [])
