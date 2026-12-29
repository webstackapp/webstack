// Log files as the log viewer shows them (LOG-1 to LOG-3).
// No Node imports: the UI uses this file too.

/** A place in a log file. The file ID finds the file again after a rotation. */
export interface LogCursor {
  file: string
  offset: number
}

export interface LogChunk {
  /** Full lines, each with its end of line. */
  text: string
  /** Null when the file does not exist yet. */
  cursor: LogCursor | null
  /** The last change of the file, in milliseconds since 1970. Null when the file does not exist. */
  modified: number | null
  /** Older lines are not in `text`, because there are too many. */
  skipped: boolean
}

export type LogLevel = 'error' | 'warn' | 'info' | 'debug'

export interface LogMark {
  level: LogLevel | null
  /** Milliseconds since 1970, or null when the line has no time. */
  time: number | null
}

const LEVELS: Record<string, LogLevel> = {
  emerg: 'error', alert: 'error', crit: 'error', error: 'error', fatal: 'error', panic: 'error',
  warn: 'warn', warning: 'warn', deprecated: 'warn', notice: 'info', info: 'info', debug: 'debug',
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const ISO = /^(?:\S+ - )?\[?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))\]? ?/
const NGINX = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \[(\w+)\]/
const PHP = /^\[(\d\d)-(\w{3})-(\d{4}) (\d\d):(\d\d):(\d\d)(?:\.\d+)?(?: ([\w/+-]+))?\] ?(.*)$/
const PHP_TIME = /^\[\d\d-\w{3}-\d{4} [^\]]+\] ?/
const PHP_LEVEL = /^(?:PHP )?(?:\w+ )?(error|warning|notice|deprecated|debug)\b/i
const STATUS = /" (\d{3}) /

/** Finds the time and the level of a line. It knows the formats of nginx, PHP, Caddy and the app. */
export function markLine(line: string): LogMark {
  if (line.startsWith('{')) return json(line)
  let m = NGINX.exec(line)
  if (m) {
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number]
    return { time: new Date(y, mo - 1, d, h, mi, s).getTime(), level: LEVELS[m[7]!] ?? null }
  }
  m = PHP.exec(line)
  if (m) {
    const month = MONTHS.indexOf(m[2]!)
    const [d, y, h, mi, s] = [m[1], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number]
    const time = month < 0 ? null : zoned([y, month, d, h, mi, s], m[7])
    return { time, level: LEVELS[PHP_LEVEL.exec(m[8]!)?.[1]?.toLowerCase() ?? ''] ?? null }
  }
  m = ISO.exec(line)
  if (m) {
    const rest = line.slice(m[0].length)
    const status = Number(STATUS.exec(rest)?.[1] ?? 0)
    // An access log has no level, so the status code gives one.
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : status ? 'info' : (LEVELS[/^\[(\w+)\]/.exec(rest)?.[1] ?? ''] ?? null)
    return { time: Date.parse(m[1]!), level }
  }
  return { time: null, level: null }
}

/** The first time in some lines, null if they have none. */
export const firstTime = (lines: readonly string[]): number | null => lines.map((l) => markLine(l).time).find((t) => t !== null) ?? null

/**
 * The marks of lines that came together. A line with no time continues the
 * line before it, for example a stack trace. `start` is the mark of the lines
 * that have no line with a time before them.
 */
export function markLines(lines: readonly string[], start: number | null): LogMark[] {
  let last: LogMark = { time: start, level: null }
  return lines.map((line) => {
    const own = markLine(line)
    return (last = own.time === null ? { time: last.time, level: own.level ?? last.level } : own)
  })
}

/** The line without its time, for a viewer that shows the time next to it. */
export const withoutTime = (line: string): string =>
  line.replace(ISO, '').replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /, '').replace(PHP_TIME, '')

function json(line: string): LogMark {
  try {
    const { level, ts } = JSON.parse(line) as { level?: unknown; ts?: unknown }
    return {
      time: typeof ts === 'number' ? ts * 1000 : null,
      level: typeof level === 'string' ? (LEVELS[level.toLowerCase()] ?? null) : null,
    }
  } catch {
    return { time: null, level: null }
  }
}

type Parts = [year: number, month: number, day: number, hour: number, minute: number, second: number]

/** The time of a clock in a named time zone. PHP writes the zone of the project. */
function zoned(parts: Parts, zone: string | undefined): number {
  if (!zone) return new Date(...parts).getTime()
  const wall = Date.UTC(...parts)
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
    const shown = Object.fromEntries(f.formatToParts(wall).map((p) => [p.type, Number(p.value)])) as Record<string, number>
    const offset = Date.UTC(shown.year!, shown.month! - 1, shown.day!, shown.hour!, shown.minute!, shown.second!) - wall
    return wall - offset
  } catch {
    // Not a zone name that this system knows.
    return new Date(...parts).getTime()
  }
}
