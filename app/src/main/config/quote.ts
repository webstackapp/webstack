// Quoting for generated config files. Values come from the user, so every
// value goes through one of these functions.
import { AppError } from '@shared/result'

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

function check(value: string): string {
  if (CONTROL.test(value)) throw new AppError('INVALID', `"${value}" has control characters.`)
  return value
}

/** Config files use forward slashes on Windows too. */
export function slashes(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.replaceAll('\\', '/') : path
}

/** nginx: a value of a directive that does not expand variables. */
export function nginx(value: string): string {
  return `"${check(value).replace(/[\\"]/g, '\\$&')}"`
}

/**
 * nginx: a value of a directive that expands variables. nginx cannot escape
 * `$`, so the generated config has a variable that holds one.
 */
export function nginxVar(value: string): string {
  return nginx(value).replaceAll('$', '${webstack_dollar}')
}

/** php.ini and FPM: a string value. */
export function ini(value: string): string {
  check(value)
  // Single quotes are raw. Double quotes expand `${NAME}`.
  if (!value.includes("'")) return `'${value}'`
  if (value.includes('${')) throw new AppError('INVALID', `"${value}" cannot be written to php.ini.`)
  return `"${value.replace(/[\\"]/g, '\\$&')}"`
}

/** Caddyfile: one token. Backslashes stay as they are, except before a quote. */
export function caddy(value: string): string {
  check(value)
  // Caddy reads `{$NAME}` and `{env.NAME}` as variables, also in quotes.
  if (/\{(\$|env\.|file\.)/.test(value)) throw new AppError('INVALID', `"${value}" cannot be written to the Caddyfile.`)
  if (!value.includes('`')) return `\`${value}\``
  // In double quotes, Caddy cannot read a backslash before a quote.
  if (/\\("|$)/.test(value)) throw new AppError('INVALID', `"${value}" cannot be written to the Caddyfile.`)
  return `"${value.replace(/"/g, '\\"')}"`
}

/**
 * Apache: one argument of a directive. Apache expands `${NAME}` everywhere and
 * cannot escape it, so the generated config defines a name for `$`.
 */
export function apache(value: string): string {
  return `"${check(value).replace(/[\\"]/g, '\\$&').replaceAll('${', '${webstack_dollar}{')}"`
}

/**
 * Apache: the folder of a `<Directory>` section. Apache reads it as a pattern,
 * but does not find the folder when the special characters are escaped. So each
 * of them becomes `?`, which matches one character.
 */
export function apacheFolder(path: string): string {
  return apache(path.replace(/[*?[\]\\]/g, '?'))
}

/** Apache: text in a regular expression. */
export function apacheRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
