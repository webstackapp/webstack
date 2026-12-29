// The config files that the user owns (functional spec 7.3), and the error
// messages of the programs that read them. Only text: no file access.
import type { Project } from '@shared/project'
import type { ConfigError } from '@shared/status'

type ServerType = Project['server']['type']

/** The full server config in manual mode (WEB-32). */
export const MANUAL = 'manual.conf'
export const TOP_SNIPPET = 'top.conf'
export const SERVER_SNIPPET = 'server.conf'
/** The additional `php.ini` (PHP-5). */
export const USER_INI = 'php.ini'

const OWNED = 'Webstack creates this file and never changes it.'

/** The first content of each file, by name in the folder of the server type. */
export const NEW_FILES: Record<ServerType | 'php', Record<string, string>> = {
  nginx: {
    [TOP_SNIPPET]: `# ${OWNED}
# nginx includes it at the end of the "http" block, before the "server" block.
# Use it for example for "map", "upstream" and "limit_req_zone".
`,
    [SERVER_SNIPPET]: `# ${OWNED}
# nginx includes it in the "server" block, before the generated locations.
# Use it for example for "location" blocks. A directive here has priority over
# the settings form.
`,
  },
  apache: {
    [TOP_SNIPPET]: `# ${OWNED}
# Apache includes it at the start of the config, before the settings of the project.
# Use it for example for "LoadModule" and "Define".
`,
    [SERVER_SNIPPET]: `# ${OWNED}
# Apache includes it at the end of the config of the project.
# Use it for example for "Location" and "Alias". A directive here has priority
# over the settings form.
`,
  },
  php: {
    [USER_INI]: `; ${OWNED}
; PHP reads it after the settings form, so a value here has priority.
`,
  },
}

/** The files that a manual config must include (WEB-33). */
const REQUIRED: Record<ServerType, string[]> = {
  nginx: ['managed-http.conf', 'managed-server.conf'],
  apache: ['managed.conf'],
}

/** The first content of the manual file: the generated config with a new first line. */
export function manualConfig(type: ServerType, generated: string): string {
  const header = [
    'The user owns this file, and Webstack does not change it.',
    `Keep the lines that include ${REQUIRED[type].map((f) => `"${f}"`).join(' and ')}.`,
    'Webstack writes the values there that it must control.',
  ]
  return header.map((l) => `# ${l}\n`).join('') + generated.slice(generated.indexOf('\n') + 1)
}

/** Says which required file a manual config does not include, or null. */
export function missingInclude(type: ServerType, text: string): string | null {
  const end = type === 'nginx' ? `["']?\\s*;` : `["']?\\s*$`
  const missing = REQUIRED[type].find((f) => {
    const name = f.replaceAll('.', '\\.')
    return !new RegExp(`^[^#\\n]*\\binclude\\s+([^;\\n]*[\\\\/"'])?${name}${end}`, 'im').test(text)
  })
  if (!missing) return null
  const what = type === 'nginx' && missing === 'managed-http.conf' ? 'the address of PHP' : 'the address of the server'
  return `The file must include "${missing}", which has ${what}.`
}

/** The place and the text of an error of `nginx -t`, `httpd -t` or PHP (WEB-35). */
export function parseConfigError(output: string): ConfigError {
  const nginx = /\[(?:emerg|alert|crit)\] (?:\d+#\d+: )?(.*?)(?: in (.+):(\d+))?\r?$/m.exec(output)
  if (nginx) return { message: nginx[1]!, file: nginx[2] ?? null, line: nginx[3] ? Number(nginx[3]) : null }
  const apache = /Syntax error on line (\d+) of ([^\r\n]+):\r?\n([^]+)/.exec(output)
  // If the error is in an included file, Apache names each file. The last one has the error.
  if (apache) return { message: apache[3]!.trim(), file: apache[2]!, line: Number(apache[1]) }
  const php = phpSyntaxError(output)
  return php ?? { message: output.trim(), file: null, line: null }
}

/**
 * `nginx -t` read the full config, and only the address of the project was not
 * free. On Windows, this occurs while Apache still uses the port (WEB-24).
 * nginx itself ignores "address in use", but not this code (WSAEACCES).
 */
export function onlyAddressDenied(output: string, address: string): boolean {
  const errors = output.match(/\[(?:emerg|alert|crit)\].*/g) ?? []
  return errors.length > 0 && errors.every((e) => e.includes(`bind() to ${address} failed (10013:`))
}

/** PHP continues after a syntax error in an ini file, so the exit code does not show it. */
export function phpSyntaxError(output: string): ConfigError | null {
  const m = /^PHP:\s+(syntax error.*) in (.+) on line (\d+)/m.exec(output)
  return m ? { message: m[1]!, file: m[2]!, line: Number(m[3]) } : null
}

/** What PHP says when it does not load an extension. PHP continues without the extension. */
export function phpLoadErrors(output: string): string[] {
  const text = output.replaceAll('\r\n', '\n')
  const found = [
    ...text.matchAll(/^(?:PHP )?Warning: +(?:PHP Startup: +)?([^]*?)\s+in Unknown on line 0$/gm),
    // For `zend_extension`, the message has no level.
    ...text.matchAll(/^((?:Failed loading |Cannot load ).+|.+ doesn't appear to be a valid Zend extension|.+ requires Zend Engine API version .+)$/gm),
  ]
  const about = /\bload|initialize module|not a PHP library|linked with|Zend/i
  // PHP 7 writes each message two times.
  return [...new Set(found.map((m) => m[1]!).filter((m) => about.test(m)).map(shortLoadError))]
}

/** PHP also names a second path that it tried. That path has no information for the user. */
function shortLoadError(message: string): string {
  const m = /^Unable to load dynamic library '(.+?)' (?:- (.+)|\(tried: .+? \((.+)\), .+)$/s.exec(message) ?? /^Failed loading (.+?): +(.+)$/s.exec(message)
  return m ? `${m[1]!.split(/[/\\]/).at(-1)} does not load: ${m[2] ?? m[3]}` : message
}
