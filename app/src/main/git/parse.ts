// Reads the output of `git status --porcelain=v2 --branch`.

export interface GitStatus {
  branch: string | null
  commit: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  changes: number
}

export function parseStatus(text: string): GitStatus {
  const s: GitStatus = { branch: null, commit: null, upstream: null, ahead: null, behind: null, changes: 0 }
  for (const line of text.split('\n')) {
    const [, key, value = ''] = /^# branch\.(\S+) (.*)$/.exec(line) ?? []
    if (key === 'oid') s.commit = value === '(initial)' ? null : value.slice(0, 7)
    else if (key === 'head') s.branch = value === '(detached)' ? null : value
    else if (key === 'upstream') s.upstream = value
    else if (key === 'ab') {
      const [ahead, behind] = value.split(' ').map((n) => Math.abs(Number(n)))
      Object.assign(s, { ahead, behind })
    } else if (/^[12u?] /.test(line)) s.changes++
  }
  return s
}

// What Git and SSH write if they need an answer that they cannot get. The
// language of the messages is English (`git.ts`).
const NEEDS_ANSWER = [
  /could not read (Username|Password)/i,
  /terminal prompts disabled/i,
  /Authentication failed/i,
  /Host key verification failed/i,
  /Permission denied \(/i,
  /Enter passphrase|passphrase for/i,
  /cannot prompt because/i,
  // The user closed the window of the Git credential manager.
  /told us to quit|User cancell?ed/i,
  /No supported authentication methods|Too many authentication failures/i,
  /Disconnected: (User aborted|No supported)|connection abandoned/i,
]
export const needsAnswer = (output: string): boolean => NEEDS_ANSWER.some((r) => r.test(output))

const MAX_LINES = 200

/** The output as a terminal shows it: a progress line replaces the one before it. */
export class Output {
  private lines: string[] = []
  private last = ''

  write(text: string): void {
    // Windows ends a line with both characters.
    const parts = (this.last + text).replace(/\r+\n/g, '\n').split('\n')
    const last = parts.pop()!
    this.lines.push(...parts.map(shown))
    this.lines = this.lines.slice(-MAX_LINES)
    // The next text can start with the rest of a line end.
    this.last = last
  }

  get text(): string {
    return [...this.lines, shown(this.last)].join('\n').trim()
  }
}

/** What stays of a line after its `\r`. */
const shown = (line: string): string => line.replace(/\r+$/, '').split('\r').pop()!.trimEnd()
