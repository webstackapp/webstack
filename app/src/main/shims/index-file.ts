// The content of `shim-index.json` (architecture.md 3.4). The shims read it,
// also while the app is closed (CLI-14). This code only makes the content, so
// the tests can check each platform.
import type { ShimIndex } from '@shared/rpc/ShimIndex'
import type { ShimProgram } from '@shared/rpc/ShimProgram'
import type { ShimScope } from '@shared/rpc/ShimScope'
import type { Settings } from '@shared/settings'
import { SHIM_GROUPS, type ShimGroup } from '@shared/tools'
import type { ProjectEnvironment } from '../runtime/environment'

export interface IndexProject {
  id: string
  name: string
  /** The real path, without links. */
  root: string
  url: string
  /** Has PHP of its own. */
  php: boolean
  environment: ProjectEnvironment
}

/** Must equal `ShimIndex::SCHEMA` in the companion. */
const SCHEMA = 1

/** The commands that the user did not turn off (CLI-11). */
export const shimNames = (groups: Settings['shims']): string[] =>
  (Object.keys(SHIM_GROUPS) as ShimGroup[]).filter((g) => groups[g]).flatMap((g) => SHIM_GROUPS[g])

export function shimIndex(defaults: ProjectEnvironment, projects: IndexProject[], groups: Settings['shims']): ShimIndex {
  const names = shimNames(groups)
  return {
    schema: SCHEMA,
    default: scope(defaults, null, names),
    projects: projects.map(({ id, name, root, url, php, environment }) => ({ id, name, root, url, scope: scope(defaults, { php, environment }, names) })),
  }
}

/** A project without PHP or without Node uses the default version of it. */
function scope(defaults: ProjectEnvironment, project: Pick<IndexProject, 'php' | 'environment'> | null, names: string[]): ShimScope {
  const own = project?.environment
  const programs: Record<string, ShimProgram> = {}
  for (const name of names) {
    const program = own?.programs.get(name) ?? defaults.programs.get(name)
    if (!program) continue
    const { title, argv, env = {}, optional = false } = program
    programs[name] = { title, argv, env, optional, default: !own?.programs.has(name) }
  }
  const env = { ...(project?.php ? {} : defaults.env), ...own?.env }
  return {
    path: [...new Set([...(own?.path ?? []), ...defaults.path])],
    env,
    defaults: { ...defaults.defaults, ...own?.defaults },
    programs,
  }
}
