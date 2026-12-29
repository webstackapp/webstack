// Electron keeps only the message of an error that crosses IPC. So channels
// that can fail for a reason the user can fix return a Result.

export type AppErrorCode =
  | 'INVALID'
  | 'NOT_FOUND'
  | 'FOLDER_MISSING'
  | 'FOLDER_IN_USE'
  | 'HOSTNAME_IN_USE'
  | 'NO_FREE_PORT'
  /** Another program has a port that the user set (PRJ-35). */
  | 'PORT_IN_USE'
  | 'NEWER_SCHEMA'
  | 'BUILD_MISSING'
  | 'CONFIG_INVALID'
  | 'COMPANION'
  | 'CATALOG_EXPIRED'
  /** A build needs software that the user must agree to install (PLT-4). */
  | 'SYSDEP_MISSING'
  | 'IN_USE'
  /** A file has different content now. */
  | 'CHANGED'
  /** The user said no in a dialog of the system. */
  | 'CANCELLED'
  /** The message of Git. */
  | 'GIT'

export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: { code: AppErrorCode; message: string } }
