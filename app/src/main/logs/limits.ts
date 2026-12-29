// The largest size of a log file (LOG-4).
import type { LogSpec } from '@shared/rpc/LogSpec'
import type { Settings } from '@shared/settings'

export type LogLimits = Pick<LogSpec, 'max_bytes' | 'keep'>

/** The companion uses new limits from the next start of a program. */
export const logLimits = ({ logs }: Pick<Settings, 'logs'>): LogLimits => ({ max_bytes: logs.max_mb * 1024 * 1024, keep: 3 })
