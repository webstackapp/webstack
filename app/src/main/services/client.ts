// The command that opens a database in a different program (SVC-31).
import { AppError } from '@shared/result'
import { databaseUrl, type Connection } from '@shared/service'
import { fill, splitCommand } from '../apps/start'

/** The program and its arguments. */
export function clientCommand(template: string, c: Connection): string[] {
  const words = splitCommand(template)
  if (!words.length) throw new AppError('INVALID', 'The command for the database program is empty.')
  return fill(words, {
    url: databaseUrl(c), host: c.host, port: String(c.port), user: c.user ?? '', password: c.password ?? '', database: c.database ?? '',
  })
}
