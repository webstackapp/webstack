// What the app finds in a project folder (functional spec 5.3). A preset only
// supplies defaults, so nothing here stays in the project (PRJ-20).
import type { CommandInput, NewProject, Project, ProjectPatch, WebSettings } from './project'
import type { Settings } from './settings'
import type { PackageManager } from './tools'

export const PRESETS = ['laravel', 'symfony', 'wordpress', 'php', 'static', 'next', 'nuxt', 'vite', 'node'] as const
export type Preset = (typeof PRESETS)[number]

/** A value, and the file that it comes from. */
export interface Found<T> {
  value: T
  /** Relative to the project folder. */
  file: string
}

/** A version line that agrees with what the file asks for. */
export interface FoundLine extends Found<string> {
  /** The text in the file, for example `^8.2`. */
  wanted: string
}

export interface Detection {
  preset: Preset
  /** The file that shows it. Null if nothing shows a preset (PRJ-23). */
  file: string | null
  mode: Project['mode']
  web: Pick<WebSettings, 'document_root' | 'url_handling'>
  /** Null if no file asks for a version, or if no available line agrees with it. */
  php: FoundLine | null
  node: FoundLine | null
  package_manager: Found<{ pm: PackageManager; /** The major version. */ line: string | null }> | null
  /** Extensions that `composer.json` needs (PHP-6). */
  extensions: string[]
  /** The processes of the preset. The registry gives them their ports. */
  commands: CommandInput[]
  /** Tasks that install the dependencies. They run only if the user agrees (PRJ-16). */
  install: CommandInput[]
  git: { remote: string | null; branch: string | null } | null
  /** What the user must know, for example a file that is not valid. */
  notes: string[]
}

/** A difference between the project and its folder (PRJ-24). */
export interface Difference {
  field: 'mode' | 'document_root' | 'url_handling' | 'php' | 'node' | 'package_manager' | 'extension' | 'command'
  /** Null if the project does not have it. */
  now: string | null
  found: string
  /** The change that makes the project agree with the folder. */
  patch: ProjectPatch
}

/** A version file of a project has a new value (CLI-19). */
export interface VersionChange extends Difference {
  project: string
  field: 'php' | 'node' | 'package_manager'
  file: string
  /** The text in the file. */
  wanted: string
}

/** The values of a new project (PRJ-22). The user can change each of them before the app makes the project. */
export function detectedProject(d: Detection, defaults: Settings['defaults']): Omit<NewProject, 'name' | 'root'> {
  const nodeLine = d.node?.value ?? defaults.node_line
  const { pm, line } = d.package_manager?.value ?? { pm: defaults.package_manager, line: null }
  const usesNode = d.commands.length > 0 || d.mode === 'proxy' || d.node !== null
  return {
    mode: d.mode,
    web: d.web,
    ...(d.mode === 'php' && {
      php_line: d.php?.value ?? defaults.php_line ?? undefined,
      php_extensions: Object.fromEntries(d.extensions.map((name) => [name, true])),
    }),
    ...(usesNode && nodeLine !== null && { node: { line: nodeLine, pm, pm_line: line } }),
    commands: [...d.commands, ...d.install],
  }
}
