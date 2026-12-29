// The version lines of the tools that a project uses (CMP-1, PM-2 to PM-4).

/** The version in `packageManager` selects the line, not the exact version. */
export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const
export type PackageManager = (typeof PACKAGE_MANAGERS)[number]

/** Packages of the catalog that run on the PHP or the Node of a project. npm is a part of Node. */
export const TOOLS = ['composer', 'pnpm', 'yarn', 'bun'] as const
export type Tool = (typeof TOOLS)[number]

/** The names that start each program of a project. */
export const PROGRAMS: Record<Tool | 'php' | 'node', readonly string[]> = {
  php: ['php'], node: ['node', 'npm', 'npx'],
  composer: ['composer'], pnpm: ['pnpm', 'pnpx'], yarn: ['yarn'], bun: ['bun', 'bunx'],
}

/** The groups of commands that work in each terminal (CLI-11). The user can turn off each group. */
export const SHIM_GROUPS = {
  php: [...PROGRAMS.php, ...PROGRAMS.composer],
  node: [...PROGRAMS.node, ...PROGRAMS.pnpm, ...PROGRAMS.yarn, ...PROGRAMS.bun],
  database: ['mysql', 'mysqldump', 'mariadb', 'mariadb-dump', 'psql', 'pg_dump', 'pg_restore', 'redis-cli'],
} as const satisfies Record<string, readonly string[]>
export type ShimGroup = keyof typeof SHIM_GROUPS

/** The Node line for "Newest": an even line gets long-term support. The newest line is the first one. */
export const newestNode = (lines: readonly string[]): string | null => lines.find((l) => Number(l) % 2 === 0) ?? lines[0] ?? null

/** The first word of a command line, after variables such as `CI=1`. Null if it is a path or something else. */
export const firstWord = (cmd: string): string | null => /^\s*(?:\w+=[^\s"']*\s+)*([\w-]+)(?=[\s;&|<>]|$)/.exec(cmd)?.[1] ?? null

export const isTool = (pkg: string): pkg is Tool => (TOOLS as readonly string[]).includes(pkg)

/** The part of a project that selects its tools. */
export interface ToolUser {
  php: { line: string } | null
  node: { line: string; pm: PackageManager; pm_line: string | null } | null
  commands?: readonly { cmd: string }[]
}

/** A command of the project starts with this program. */
const starts = ({ commands = [] }: Pick<ToolUser, 'commands'>, program: keyof typeof PROGRAMS): boolean =>
  commands.some(({ cmd }) => PROGRAMS[program].includes(firstWord(cmd) ?? ''))

/** The PHP that a project needs. A project without PHP files can need it for its commands. */
export const neededPhp = <T extends { line: string }>(p: Pick<ToolUser, 'commands'> & { mode: string; php: T | null }): T | null =>
  p.mode === 'php' || starts(p, 'php') || starts(p, 'composer') ? p.php : null

/**
 * The oldest Node line that each line of a package manager works with. The app
 * selects no other line by itself, so a new major version is never a surprise.
 */
const OLDEST_NODE: Record<Exclude<Tool, 'composer'>, Record<string, number>> = {
  pnpm: { 8: 16, 9: 18, 10: 18, 11: 22, 12: 18 },
  yarn: { 1: 4, 3: 12, 4: 18 },
  bun: { 1: 0 },
}

/** Composer 2.3 and newer need PHP 7.2.5. The line 2.2 has long-term support. */
const composerLine = (php: string): string => (php.localeCompare('7.2', 'en', { numeric: true }) < 0 ? '2.2' : '2')

/**
 * The line of a tool for a project. `lines` are the lines to choose from. Null
 * if none of them works, or if the project has no PHP or no Node for the tool.
 */
export function toolLine({ php, node }: ToolUser, tool: Tool, lines: readonly string[]): string | null {
  if (tool === 'composer') return php && composerLine(php.line)
  if (!node) return null
  if (node.pm === tool && node.pm_line !== null) return node.pm_line
  const oldest = OLDEST_NODE[tool]
  const works = lines.filter((l) => (oldest[l] ?? Infinity) <= Number(node.line))
  return works.reduce<string | null>((a, b) => (a === null || Number(b) > Number(a) ? b : a), null)
}

/** The tools that a project needs. */
export function neededTools(user: ToolUser): Tool[] {
  const { php, node } = user
  return TOOLS.filter((t) => (t === 'composer' ? php !== null : node !== null && (node.pm === t || starts(user, t))))
}
