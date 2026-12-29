// The scripts of `package.json` that start a development server. Vite does not
// read `PORT`, and Next.js must know the hostname, so they need arguments.
import { join } from 'node:path'
import { readSmall } from './read'

/** One plain call of the program. In all other scripts, more arguments could go to the wrong program. */
const plain = (script: string, program: string): boolean => new RegExp(`^${program}(?=\\s|$)[^&|;<>$\`"'\\\\]*$`).test(script.trim())

/** The arguments that a script needs to use the port and the hostname of Webstack. */
function serverArgs(script: string): string[] {
  // `PORT` is enough for Nuxt and Next.js, unless the script has a port.
  const port = /(^|\s)(-p|--port)[\s=]/.test(script) ? ['--port {port}'] : []
  if (plain(script, 'next dev')) return [...port, '-H {hostname}']
  if (plain(script, 'nuxt dev')) return port
  // Without `--strictPort`, Vite takes a different port if this one is in use. `vp` is Vite+.
  return plain(script, '(vite( dev| serve)?|vp dev)') ? ['--port {port} --strictPort'] : []
}

/** `cmd` starts the script with the program `pm`. */
export function withServerArgs(cmd: string, pm: string, script: string): string {
  const args = serverArgs(script)
  // npm keeps the arguments before `--` for itself.
  return args.length ? [cmd, ...(pm === 'npm' ? ['--'] : []), ...args].join(' ') : cmd
}

/**
 * The command line of a process that serves HTTP, with the arguments that its
 * script needs. A command that has arguments of its own does not change.
 */
export async function serverCommand(cmd: string, cwd: string): Promise<string> {
  const [, pm, run, name] = /^\s*(npm|pnpm|yarn|bun)( run)? ([\w:.-]+)\s*$/.exec(cmd) ?? []
  // Without `run`, npm knows only some scripts.
  if (!pm || !name || (pm === 'npm' && !run && name !== 'start')) return cmd
  try {
    const { scripts } = JSON.parse(await readSmall(join(cwd, 'package.json'))) as { scripts?: Record<string, unknown> }
    const script = scripts?.[name]
    return typeof script === 'string' ? withServerArgs(cmd.trim(), pm, script) : cmd
  } catch {
    // The package manager shows what is wrong with the file.
    return cmd
  }
}
