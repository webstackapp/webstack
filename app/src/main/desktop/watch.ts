// Collects problems for one notification.

export interface Trouble {
  key: string
  text: string
}

export interface WatchTimes {
  /** A short problem, for example during a restart of a process, needs no notification. */
  waitMs: number
  /** A process that fails again and again tells the user only one time in this period. */
  quietMs: number
}

const TIMES: WatchTimes = { waitMs: 3000, quietMs: 60_000 }

export class Watch {
  /** Problems that the user knows, or gets with the next call. */
  private readonly known = new Map<string, string>()
  /** New problems, and the time to tell about each one. */
  private readonly waiting = new Map<string, number>()
  private readonly told = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined

  /** `tell` gets all new problems together. */
  constructor(
    private readonly tell: (list: Trouble[]) => void,
    private readonly times = TIMES,
  ) {}

  /** The state of one thing now. Null: it is good. */
  set(key: string, text: string | null): void {
    if (text === null) {
      this.known.delete(key)
      this.waiting.delete(key)
      return
    }
    const old = this.known.has(key)
    this.known.set(key, text)
    if (old) return
    // If the problem stays, the user hears about it after the quiet time.
    this.waiting.set(key, Math.max(Date.now() + this.times.waitMs, this.quietEnd(key)))
    this.schedule()
  }

  /** The user starts it again, so a new failure is news. */
  restart(key: string): void {
    this.set(key, null)
    this.told.delete(key)
  }

  /** Forgets everything that is not in the list. */
  keep(keys: readonly string[]): void {
    for (const key of [...this.known.keys(), ...this.told.keys()]) if (!keys.includes(key)) this.restart(key)
  }

  private quietEnd(key: string): number {
    return (this.told.get(key) ?? -Infinity) + this.times.quietMs
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (this.waiting.size) this.timer = setTimeout(() => this.flush(), Math.min(...this.waiting.values()) - Date.now())
  }

  private flush(): void {
    const now = Date.now()
    const list = [...this.waiting.keys()].filter((key) => this.quietEnd(key) <= now).map((key) => ({ key, text: this.known.get(key)! }))
    for (const { key } of list) {
      this.waiting.delete(key)
      this.told.set(key, now)
    }
    this.schedule()
    if (list.length) this.tell(list)
  }
}
