// The checks of the computer (LOG-6) and the diagnostics file (LOG-7).
import type { Leftover } from './rpc/Leftover'

export interface AppCheck {
  /** `missing`: the app does not find the choice of the user. `none`: it finds no application at all. */
  state: 'found' | 'missing' | 'none'
  /** Null for the command of the user. */
  name: string | null
}

export interface SystemChecks {
  /** Null if Git is not on this computer. */
  git: { path: string; version: string } | null
  editor: AppCheck
  terminal: AppCheck
  /** Servers of the app that run, but that this run of the app did not start. Null if the companion does not answer. */
  leftovers: Leftover[] | null
}

/** A file of the archive. */
export interface DiagnosticsFile {
  name: string
  text: string
}
