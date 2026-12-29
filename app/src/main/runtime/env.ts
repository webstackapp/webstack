// The environment of project processes. They get only what programs need, so
// a project does not depend on how the app was started.

const COMMON = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']
const UNIX = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR']
const WINDOWS = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'HOMEDRIVE',
  'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
]

export function baseEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of [...COMMON, ...(platform === 'win32' ? WINDOWS : UNIX)]) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/** The variables that the programs of a project need on this system. A terminal does not have them. */
export const systemEnv = (platform: NodeJS.Platform): Record<string, string> =>
  // The PostgreSQL library looks for a Kerberos ticket first. macOS does not permit that in a forked process,
  // so a worker of PHP-FPM can crash.
  // The SNMP library in PHP 8.4 and newer looks for a list of MIB files that the build does not have. It writes
  // an error for each one at each start of PHP. An empty list prevents that.
  platform === 'darwin' ? { PGGSSENCMODE: 'disable', MIBS: '' } : {}

/** The same for the servers and commands of a project. */
export function projectEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  return { ...baseEnv(env, platform), ...systemEnv(platform) }
}

const PROXY = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']
const LOCAL = ['localhost', '127.0.0.1', '::1']

/** The proxy variables of the system. Only processes and tasks get them. Empty if there is no proxy. */
export function proxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  // If the two forms are different, most programs use the one in lower case.
  for (const name of PROXY) {
    const value = env[name.toLowerCase()] || env[name]
    if (value) out[name] = value
  }
  return Object.keys(out).some((name) => name !== 'NO_PROXY') ? out : {}
}

/**
 * The proxy variables for a command of a project, in upper and lower case. A
 * request to a project does not go to the proxy. `own` has the variables that
 * the user gives to the command: they replace the two forms.
 */
export function commandProxy(proxy: Record<string, string>, hostnames: string[], own: string[], platform: NodeJS.Platform): Record<string, string> {
  if (Object.keys(proxy).length === 0) return {}
  const list = (proxy['NO_PROXY'] ?? '').split(/[\s,]+/).filter(Boolean)
  const all = { ...proxy, NO_PROXY: list.includes('*') ? '*' : [...new Set([...list, ...LOCAL, ...hostnames])].join(',') }
  const replaced = new Set(own.map((name) => name.toUpperCase()))
  return Object.fromEntries(
    Object.entries(all)
      .filter(([name]) => !replaced.has(name))
      // Windows does not know two forms of one name.
      .flatMap(([name, value]) => (platform === 'win32' ? [[name, value]] : [[name, value], [name.toLowerCase(), value]])),
  )
}
