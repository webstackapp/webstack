// Path text only. No Node imports: the UI uses it too.

/** The path of `path` relative to `root`, with `/`. Null when it is not in `root`. */
export function pathInside(root: string, path: string): string | null {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
  // Only a Windows path has backslashes as separators.
  const windows = /^[A-Za-z]:|^\\\\/.test(root)
  const [r, p] = windows ? [norm(root), norm(path)] : [root.replace(/\/+$/, ''), path.replace(/\/+$/, '')]
  const same = (a: string, b: string): boolean => (windows ? a.toLowerCase() === b.toLowerCase() : a === b)
  if (same(p, r)) return ''
  return same(p.slice(0, r.length + 1), `${r}/`) ? p.slice(r.length + 1) : null
}
