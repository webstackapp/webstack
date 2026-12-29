// The IDs of projects (PRJ-1) and commands. An ID is a file name on all three systems.

// Windows does not accept these names for files and folders.
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/

export function slug(name: string, max = 50): string {
  const s = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, max)
    .replace(/^-+|-+$/g, '')
  if (s === '') return 'project'
  return RESERVED.test(s) ? `${s}-project` : s
}

/** Adds `-2`, `-3`, ... when the ID is in use. */
export function uniqueId(name: string, used: ReadonlySet<string>, max?: number): string {
  const base = slug(name, max)
  if (!used.has(base)) return base
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`
}
