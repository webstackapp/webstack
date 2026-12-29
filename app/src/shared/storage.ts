// The disk space that Webstack uses (APP-35).

/** `packages`: from `npm install -g`. `downloads`: the parts of stopped downloads. */
export const DISK_CATEGORIES = ['runtimes', 'services', 'packages', 'logs', 'downloads', 'other'] as const
export type DiskCategory = (typeof DISK_CATEGORIES)[number]

export interface DiskUse {
  /** Bytes. */
  sizes: Record<DiskCategory, number>
  /** Free bytes on the disk of the data folder. Null if the system does not tell it. */
  free: number | null
  /** The user can move the data folder (DATA-4). */
  movable: boolean
  /** The folder of the last move, if it still has files of Webstack. */
  old: string | null
}

/** What a move of the data folder does. */
export interface MovePlan {
  /** The new data folder. */
  path: string
  /** Bytes. */
  size: number
  free: number | null
  enough: boolean
}

/** A move of the data folder that runs. */
export interface MoveView {
  from: string
  to: string
  state: 'copy' | 'stops' | 'failed'
  percent: number
  error: string | null
}
