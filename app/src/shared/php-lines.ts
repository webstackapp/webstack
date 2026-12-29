// PHP lines that the app offers when it has no catalog (PHP-1, PHP-2).
// `phpOptions` of the system store uses the catalog when there is one.

export interface PhpLine {
  line: string
  /** End of security support, `YYYY-MM-DD`. */
  eol: string
}

const LINES: readonly PhpLine[] = [
  { line: '8.5', eol: '2029-12-31' },
  { line: '8.4', eol: '2028-12-31' },
  { line: '8.3', eol: '2027-12-31' },
  { line: '8.2', eol: '2026-12-31' },
  { line: '8.1', eol: '2025-12-31' },
  { line: '8.0', eol: '2023-11-26' },
  { line: '7.4', eol: '2022-11-28' },
  { line: '7.3', eol: '2021-12-06' },
  { line: '7.2', eol: '2020-11-30' },
  { line: '7.1', eol: '2019-12-01' },
  { line: '7.0', eol: '2019-01-10' },
]

/** Linux has no builds before 7.2. */
export function phpLines(platform: string): readonly PhpLine[] {
  return platform === 'linux' ? LINES.filter((l) => l.line !== '7.0' && l.line !== '7.1') : LINES
}

/** `eol` is a date, `YYYY-MM-DD`. The line has support on that day. */
export function isEol(eol: string, today = new Date()): boolean {
  return today.toISOString().slice(0, 10) > eol
}

/** The compiler of the PHP builds for Windows. An extension needs the same one. Null for a line that is newer than this list. */
export function windowsCompiler(line: string): string | null {
  if (['7.0', '7.1'].includes(line)) return 'vc14'
  if (['7.2', '7.3', '7.4'].includes(line)) return 'vc15'
  if (['8.0', '8.1', '8.2', '8.3'].includes(line)) return 'vs16'
  return ['8.4', '8.5'].includes(line) ? 'vs17' : null
}
