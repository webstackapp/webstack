// What the Runtimes screen and the Downloads panel show.
import { isTool, neededTools, toolLine, type ToolUser } from './tools'

export interface BuildInfo {
  version: string
  /** Our build number for the same version. */
  revision: number
  /** Bytes on disk of an installed build, bytes to download of a new one. */
  size: number
}

export interface RuntimeLine {
  /** Version line, for example `8.3`. */
  line: string
  /** `active`, `security`, `eol` or `unavailable` (catalog.md 4). Null if the catalog does not list the line. */
  status: string | null
  /** End of security support, `YYYY-MM-DD`. */
  eol: string | null
  /** Why the line is not available on this system (SVC-4). */
  reason: string | null
  /** The newest build of the catalog. */
  newest: BuildInfo | null
  installed: BuildInfo | null
  /** `newest` is newer than `installed` (RT-9). */
  update: boolean
  /** Names of the projects that use the line. */
  used_by: string[]
  /** Names of the running projects that restart after an install (RT-4). */
  restarts: string[]
  /** Names of the system dependencies that `newest` needs and the system does not have (PLT-4). */
  needs: string[]
}

/** Software outside the data folder, for example the Visual C++ runtime on Windows. */
export interface SystemDependency {
  id: string
  name: string
  /** Null if it is not installed. */
  version: string | null
  /** The lowest version that the installed builds accept. */
  minimum: string | null
  /** It is installed and new enough. */
  ok: boolean
  /** Names of the installed packages that need it. */
  needed_by: string[]
}

export interface RuntimePackage {
  id: string
  /** `runtime`, `tool`, `service` or `server` (catalog.md 4). */
  kind: string
  name: string
  /** The app itself needs it, so it cannot be uninstalled. */
  required: boolean
  /** Newest line first. */
  lines: RuntimeLine[]
}

export interface CatalogStatus {
  checking: boolean
  /** When the app got the catalog. Null if there is no catalog. */
  fetched_at: string | null
  /** New downloads need the user to confirm. */
  expired: boolean
  /** Why the last check did not work. */
  error: string | null
}

/** A version of the app itself, and the page with its download. */
export interface AppRelease {
  version: string
  page: string
}

export interface RuntimesView {
  catalog: CatalogStatus
  /** The newest version of the app, if it is newer than this one (UPD-1). */
  app: AppRelease | null
  packages: RuntimePackage[]
  /** Empty on macOS and Linux, and until the app has a catalog and the first check has ended. */
  sysdeps: SystemDependency[]
}

export interface Download {
  id: string
  /** The package, or the system dependency. */
  package: string
  /** Empty for a system dependency. */
  line: string
  /** Name of the package. */
  name: string
  /** Empty for a system dependency. */
  version: string
  state: 'waiting' | 'running' | 'done' | 'failed'
  /** `install`: the installer of the vendor runs. It cannot be cancelled. */
  phase: 'download' | 'verify' | 'unpack' | 'install'
  bytes: number
  /** 0 if it is not known. */
  total: number
  error: string | null
}

export interface InstallOptions {
  /** The user confirmed a download from an expired catalog. */
  allow_expired?: boolean
  /**
   * What to do when the system does not have a system dependency: true
   * installs it too, false does not. If it is absent, the answer is
   * `SYSDEP_MISSING`, because the user must agree first (PLT-4).
   */
  sysdeps?: boolean
}

export const isActive = (d: Download): boolean => d.state === 'waiting' || d.state === 'running'

/** What a project runs on. */
export interface Needs extends ToolUser {
  /** The web server. */
  server: string
  /** The packages of its services. `line` is null if the newest one is correct. */
  services?: readonly { package: string; line: string | null }[]
}
export interface MissingBuild {
  package: string
  line: string
  name: string
  /** Bytes to download. */
  size: number
  /** Names of the system dependencies that the build needs and the system does not have (PLT-4). */
  needs: string[]
}

/** Builds that a project needs, that the catalog has, and that are not installed (PRJ-15). */
export function missingBuilds(packages: readonly RuntimePackage[], project: Needs): MissingBuild[] {
  const { php, node, server, services = [] } = project
  const tools: readonly string[] = neededTools(project)
  /** The line that the project uses. Null: the project does not need the package. */
  const lineOf = (p: RuntimePackage): string | null => {
    if (p.id === 'php') return php && php.line
    if (p.id === 'node') return node && node.line
    if (isTool(p.id)) {
      if (!tools.includes(p.id)) return null
      const lines = (has: 'installed' | 'newest'): string[] => p.lines.filter((l) => l[has]).map((l) => l.line)
      return toolLine(project, p.id, lines('installed')) ?? toolLine(project, p.id, lines('newest'))
    }
    if (!p.required && p.id !== server && !services.some((s) => s.package === p.id)) return null
    return (p.lines.find((l) => l.installed) ?? p.lines.find((l) => l.newest))?.line ?? null
  }
  return packages.flatMap((p) => {
    // A project can use two versions of a database.
    const exact = services.flatMap((s) => (s.package === p.id && s.line) || [])
    const wanted = exact.length ? exact : [lineOf(p)]
    return p.lines.flatMap((line) => {
      if (!wanted.includes(line.line) || !line.newest || line.installed) return []
      const named = exact.length > 0 || p.id === 'php' || p.id === 'node'
      return [{ package: p.id, line: line.line, name: named ? `${p.name} ${line.line}` : p.name, size: line.newest.size, needs: line.needs }]
    })
  })
}

/** Microsoft licence terms of the Visual C++ runtime. The app shows them before the install. */
export const VC_RUNTIME_LICENCE = 'https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/'
