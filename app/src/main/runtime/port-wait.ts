// Waits for ports that another program uses.
//
// While something cannot start because of a port, this class looks at the port
// at intervals. When no program uses it, the owner tries the start again.
import type { PortCheckResult } from '@shared/rpc/PortCheckResult'

/** The companion looks for the program that has the port, so the interval is not short. */
const INTERVAL_MS = 5000

interface Wait {
  ports: readonly number[]
  free: () => void
}

/** The program that has the port, in words. The process of a different user is not known, only its service or its user. */
export const portHolder = (check?: Pick<PortCheckResult, 'program' | 'pid' | 'user'>): string =>
  check?.program ? `"${check.program}"${check.pid ? ` (process ${check.pid})` : ''}`
    : check?.user ? `a program of the user "${check.user}"` : 'another program'

export class PortWait {
  private readonly waits = new Map<string, Wait>()
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly check: (host: string, port: number) => Promise<PortCheckResult>,
    private readonly hosts: () => readonly string[] = () => ['127.0.0.1'],
    private readonly interval = INTERVAL_MS,
  ) {}

  /** Calls `free` one time, when no program uses the ports. */
  start(key: string, ports: readonly number[], free: () => void): void {
    this.waits.set(key, { ports, free })
    this.schedule()
  }

  has(key: string): boolean {
    return this.waits.has(key)
  }

  /** Without a key, it ends all waits. */
  end(key?: string): void {
    if (key === undefined) this.waits.clear()
    else this.waits.delete(key)
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      void this.look().finally(() => {
        this.timer = undefined
        if (this.waits.size) this.schedule()
      })
    }, this.interval).unref()
  }

  private async look(): Promise<void> {
    await Promise.all(
      [...this.waits].map(async ([key, wait]) => {
        const checks = wait.ports.flatMap((port) => this.hosts().map((host) => this.check(host, port)))
        // The companion can be gone for a moment.
        const results = await Promise.all(checks).catch(() => null)
        // A port that this user may not open is not in use. The start knows what to do then.
        if (!results?.every((r) => r.free || r.denied) || this.waits.get(key) !== wait) return
        this.waits.delete(key)
        wait.free()
      }),
    )
  }
}
