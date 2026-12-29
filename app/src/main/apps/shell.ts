// The shell in a terminal of the user, with the programs of a project first on
// `PATH` (CLI-1).
//
// The profile of the user can start a different version manager, so the
// folders of the project go on `PATH` after the profile. This occurs one time:
// a version that the user selects later stays.
import { posix } from 'node:path'
import { GENERATED } from '../config/types'

export interface Session {
  folder: string
  /** Folders for the start of `PATH`. */
  path: string[]
  env: Record<string, string>
  /** Only for the names that the terminal does not have, as in the shims. */
  defaults?: Record<string, string>
  /** Runs in the shell. The terminal stays open after it. */
  command?: string[] | undefined
}

export interface ShellStart {
  /** The files that the shell reads, by absolute path. They can contain secrets. */
  files: Record<string, string>
  /** What the terminal runs. */
  argv: string[]
}

const PLAIN = /^[\w@%+=:,./-]+$/
const shQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`
const fishQuote = (s: string): string => `'${s.replace(/[\\']/g, '\\$&')}'`
const psQuote = (s: string): string => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`
const cmdQuote = (s: string): string => (/^[\w@+:,./\\-]+$/.test(s) ? s : `"${s}"`)

const words = (command: string[], quote: (s: string) => string): string => command.map((w) => (PLAIN.test(w) ? w : quote(w))).join(' ')

/** The command as the user can type it. */
export const commandLine = (command: string[], platform: NodeJS.Platform): string =>
  platform === 'win32' ? command.map(cmdQuote).join(' ') : words(command, shQuote)

/** A POSIX shell, and also bash and zsh, can read it two times. */
function envSh({ path, env, defaults = {} }: Session): string {
  const first = shQuote(path.join(':'))
  const lines = Object.entries(env).map(([name, value]) => `export ${name}=${shQuote(value)}`)
  for (const [name, value] of Object.entries(defaults)) lines.push(`[ -n "\${${name}+x}" ] || export ${name}=${shQuote(value)}`)
  if (path.length) lines.push(`case "$PATH" in ${first}:*) ;; *) export PATH=${first}:"$PATH" ;; esac`)
  return `# ${GENERATED}\n${lines.join('\n')}\n`
}

function envFish({ path, env, defaults = {} }: Session): string {
  const lines = Object.entries(env).map(([name, value]) => `set -gx ${name} ${fishQuote(value)}`)
  for (const [name, value] of Object.entries(defaults)) lines.push(`set -q ${name}; or set -gx ${name} ${fishQuote(value)}`)
  if (path.length) lines.push(`test "$PATH[1]" = ${fishQuote(path[0]!)}; or set -gx PATH ${path.map(fishQuote).join(' ')} $PATH`)
  return `# ${GENERATED}\n${lines.join('\n')}\n`
}

// zsh reads this file first. The user has the other files, in their usual
// folder. `precmd` runs before the first prompt, thus after all of them.
const ZSHENV = `# ${GENERATED}
if [[ -n $WEBSTACK_ZDOTDIR ]]; then export ZDOTDIR=$WEBSTACK_ZDOTDIR; else unset ZDOTDIR; fi
unset WEBSTACK_ZDOTDIR
_webstack_start() {
  precmd_functions=(\${precmd_functions:#_webstack_start})
  unfunction _webstack_start
  source $WEBSTACK_TERMINAL/env.sh
  rehash
  local run=$WEBSTACK_RUN
  unset WEBSTACK_TERMINAL WEBSTACK_RUN
  if [[ -n $run ]]; then
    print -r -- "> $run"
    print -rs -- $run
    eval $run
  fi
}
precmd_functions+=(_webstack_start)
[[ ! -f \${ZDOTDIR:-$HOME}/.zshenv ]] || source \${ZDOTDIR:-$HOME}/.zshenv
`

// The terminals of macOS start a login shell, those of Linux do not.
const BASHRC = `# ${GENERATED}
if [[ $OSTYPE == darwin* ]]; then
  [[ ! -r /etc/profile ]] || source /etc/profile
  for _webstack_file in ~/.bash_profile ~/.bash_login ~/.profile; do
    if [[ -r $_webstack_file ]]; then source "$_webstack_file"; break; fi
  done
  unset _webstack_file
elif [[ -r ~/.bashrc ]]; then
  source ~/.bashrc
fi
source "$WEBSTACK_TERMINAL/env.sh"
_webstack_start() {
  local run=$WEBSTACK_RUN
  unset WEBSTACK_RUN _webstack_prompt
  unset -f _webstack_start
  if [[ -n $run ]]; then
    printf '> %s\\n' "$run"
    history -s "$run"
    eval "$run"
  fi
}
unset WEBSTACK_TERMINAL
# The command runs at the first prompt, so that Ctrl+C stops only the command.
if [[ -n $WEBSTACK_RUN ]]; then
  _webstack_prompt=$PROMPT_COMMAND
  PROMPT_COMMAND='PROMPT_COMMAND=$_webstack_prompt; _webstack_start; eval "$PROMPT_COMMAND"'
fi
`

const FISH = `# ${GENERATED}
source $WEBSTACK_TERMINAL/env.fish
set -e WEBSTACK_TERMINAL
if set -q WEBSTACK_RUN
  function _webstack_start --on-event fish_prompt
    set -l run $WEBSTACK_RUN
    set -e WEBSTACK_RUN
    functions -e _webstack_start
    echo "> $run"
    eval $run
  end
end
`

/** macOS and Linux. `dir`: a private folder for the files. */
export function unixShell(session: Session, { dir, shell, platform }: { dir: string; shell: string; platform: NodeJS.Platform }): ShellStart {
  const file = (name: string): string => posix.join(dir, name)
  const name = posix.basename(shell)
  const { command } = session
  const login = platform === 'darwin' ? ' -l' : ''
  const files: Record<string, string> = { [file('env.sh')]: envSh(session) }
  const lines = [`cd ${shQuote(session.folder)} || exit`, `export WEBSTACK_TERMINAL=${shQuote(dir)}`]
  // Warp starts in the folder of this file, and new tabs then open there. The
  // escape sequence OSC 7 tells it the folder of the project.
  if (platform === 'darwin') lines.push(`printf '\\033]7;file://%s%s\\007' "$(hostname)" ${shQuote(session.folder.split('/').map(encodeURIComponent).join('/'))}`)
  if (command) lines.push(`export WEBSTACK_RUN=${shQuote(words(command, name === 'fish' ? fishQuote : shQuote))}`)
  // Also for a profile that starts a different shell.
  lines.push('. "$WEBSTACK_TERMINAL/env.sh"')
  const exec = `exec ${shQuote(shell)}`
  switch (name) {
    case 'zsh':
      files[file('.zshenv')] = ZSHENV
      lines.push('[ -z "$ZDOTDIR" ] || export WEBSTACK_ZDOTDIR="$ZDOTDIR"', 'export ZDOTDIR="$WEBSTACK_TERMINAL"', `${exec}${login}`)
      break
    case 'bash':
      files[file('bashrc')] = BASHRC
      lines.push(`${exec} --rcfile "$WEBSTACK_TERMINAL/bashrc" -i`)
      break
    case 'fish':
      files[file('env.fish')] = envFish(session)
      files[file('init.fish')] = FISH
      lines.push(`${exec}${login} -C 'source $WEBSTACK_TERMINAL/init.fish'`)
      break
    default:
      if (command) lines.push('trap : INT', words(command, shQuote), 'trap - INT')
      lines.push('unset WEBSTACK_TERMINAL WEBSTACK_RUN', exec)
  }
  // The terminals of macOS open a file with this name as a program. Two names,
  // because a second terminal can open before the first one has read its file.
  const start = file(command ? 'run.command' : 'project.command')
  files[start] = `#!/bin/sh\n# ${GENERATED}\n${lines.join('\n')}\n`
  return { files, argv: [start] }
}

/**
 * PowerShell reads the environment from a file, because a terminal that runs
 * can ignore the one that it gets. The code has no double quotes: Windows
 * Terminal does not keep them. It is not a script file, because the execution
 * policy of Windows blocks those.
 */
export function powerShell(session: Session, { dir, exe }: { dir: string; exe: string }): ShellStart {
  const file = `${dir}\\environment.json`
  const code = [
    `$webstack = Get-Content -Raw -Encoding UTF8 -LiteralPath ${psQuote(file)} | ConvertFrom-Json`,
    `$webstack.env.PSObject.Properties | ForEach-Object { Set-Item -LiteralPath ('Env:' + $_.Name) -Value $_.Value }`,
    `$webstack.defaults.PSObject.Properties | Where-Object { -not (Test-Path -LiteralPath ('Env:' + $_.Name)) } | ForEach-Object { Set-Item -LiteralPath ('Env:' + $_.Name) -Value $_.Value }`,
    `$env:Path = $webstack.path + $env:Path`,
    'Remove-Variable webstack',
    // The profile can change the folder.
    `Set-Location -LiteralPath ${psQuote(session.folder)}`,
    ...(session.command ? [`& ${session.command.map(psQuote).join(' ')}`] : []),
  ]
  const text = JSON.stringify({ path: session.path.map((p) => `${p};`).join(''), env: session.env, defaults: session.defaults ?? {} }, null, 2)
  return { files: { [file]: text }, argv: [exe, '-NoLogo', '-NoExit', '-Command', code.join('; ')] }
}

/** The Command Prompt has no profile, so it gets the environment from its parent. */
export const commandPrompt = ({ command }: Session, exe: string): ShellStart => ({
  files: {},
  argv: command ? [exe, '/k', commandLine(command, 'win32')] : [exe],
})

/** The environment of the parent with that of the session. */
export function sessionEnv(
  base: Record<string, string>, { path, env, defaults = {} }: Pick<Session, 'path' | 'env' | 'defaults'>, platform: NodeJS.Platform,
): Record<string, string> {
  const windows = platform === 'win32'
  const nameIn = (vars: Record<string, string>, name: string): string | undefined =>
    Object.keys(vars).find((n) => (windows ? n.toLowerCase() === name.toLowerCase() : n === name))
  const out = Object.fromEntries(Object.entries(base).filter(([name]) => nameIn(env, name) === undefined))
  Object.assign(out, env)
  for (const [name, value] of Object.entries(defaults)) if (nameIn(out, name) === undefined) out[name] = value
  const name = nameIn(out, 'PATH') ?? 'PATH'
  out[name] = [...path, out[name] ?? ''].filter(Boolean).join(windows ? ';' : ':')
  return out
}
