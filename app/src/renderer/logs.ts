// Follows log files for the log viewer (LOG-2, LOG-3).
import { onUnmounted, ref, shallowRef, watch, type Ref, type ShallowRef } from 'vue'
import { firstTime, markLines, withoutTime, type LogCursor, type LogLevel, type LogMark } from '@shared/log'
import { call } from './api'

export interface LogLine extends LogMark {
  key: number
  source: string
  text: string
}

/** The oldest lines go away above this number. The files keep them. */
export const MAX_LINES = 5000
const INTERVAL_MS = 700
// Colour codes of programs. The viewer shows plain text.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const RANK: Record<LogLevel, number> = { error: 3, warn: 2, info: 1, debug: 0 }

/** Lines that match the text and have at least the level. */
export function filterLines(lines: readonly LogLine[], text: string, level: LogLevel | null): readonly LogLine[] {
  const words = text.trim().toLowerCase()
  if (words === '' && level === null) return lines
  return lines.filter((l) => (level === null || (l.level !== null && RANK[l.level] >= RANK[level])) && l.text.toLowerCase().includes(words))
}

/**
 * Reads the sources again and again while the component exists. More than one
 * source gives one list by time. `raw` keeps the lines as the program wrote them.
 */
export function useLogs(
  project: string | null,
  sources: Readonly<Ref<readonly string[]>>,
  { raw = false } = {},
): { lines: ShallowRef<readonly LogLine[]>; paused: Ref<boolean>; error: Ref<string | null>; cut: Ref<boolean>; clear: () => void } {
  const lines = shallowRef<readonly LogLine[]>([])
  /** Old lines went away. */
  const cut = ref(false)
  const paused = ref(false)
  const error = ref<string | null>(null)
  function clear(): void {
    lines.value = []
    cut.value = false
  }
  let key = 0
  /** Changes when the sources change or the component goes away, so an old loop ends. */
  let run = 0

  async function follow(mine: number, names: readonly string[]): Promise<void> {
    const cursors = new Map<string, LogCursor | null>()
    /** The time of the last line of each source. */
    const last = new Map<string, number>()
    while (mine === run) {
      if (!paused.value) {
        try {
          const chunks = await Promise.all(names.map((s) => call('logs:read', project, s, cursors.get(s) ?? null)))
          if (mine !== run) return
          const added: LogLine[] = []
          chunks.forEach((chunk, i) => {
            const source = names[i]!
            const first = !cursors.get(source)
            cursors.set(source, chunk.cursor)
            const list = chunk.text.split('\n')
            if (raw) {
              // Each line has an end, so the last part is empty.
              for (const text of list.slice(0, -1)) added.push({ key: key++, source, text, time: null, level: null })
              return
            }
            const texts = list.map((line) => line.replace(ANSI, '').trimEnd()).filter((text) => text !== '')
            // The lines of a file with no times get the time of its last change. A new line gets the time
            // of its arrival, in full seconds, because many programs write their times like that.
            const start = first ? (firstTime(texts) ?? chunk.modified) : Math.max(Math.floor(Date.now() / 1000) * 1000, last.get(source) ?? 0)
            markLines(texts, start).forEach((mark, n) => {
              if (mark.time !== null) last.set(source, mark.time)
              added.push({ key: key++, source, text: withoutTime(texts[n]!), ...mark })
            })
          })
          if (added.length > 0) {
            const all = [...lines.value, ...added]
            if (names.length > 1) all.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.key - b.key)
            if (all.length > MAX_LINES) cut.value = true
            lines.value = all.slice(-MAX_LINES)
          }
          error.value = null
        } catch (e) {
          error.value = (e as Error).message
        }
      }
      await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS))
    }
  }

  watch(
    sources,
    (names) => {
      run++
      clear()
      if (names.length > 0) void follow(run, names)
    },
    { immediate: true },
  )
  onUnmounted(() => run++)

  return { lines, paused, error, cut, clear }
}
