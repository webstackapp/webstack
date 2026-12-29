// The Git state of a project and the Git commands that the app runs
// (functional spec 13).

export type GitAction = 'fetch' | 'pull' | 'push'

/** The last Git command of a project, or a clone. */
export interface GitRun {
  action: GitAction | 'clone'
  state: 'running' | 'done' | 'failed'
  /** What the user can type to do the same. */
  command: string
  output: string
  /** Git needed an answer of the user, for example a password. */
  needs_answer: boolean
}

export interface GitRemote {
  name: string
  /** Without a password. */
  url: string
  /** The page of the repository, for remotes on the web. */
  web: string | null
}

/** A project whose root is a Git repository (GIT-4). */
export interface GitState {
  project: string
  /** Null: no branch, thus `commit` is checked out directly. */
  branch: string | null
  /** The short ID. Null before the first commit. */
  commit: string | null
  /** For example `origin/main`. Null: the branch has none. */
  upstream: string | null
  /** Null: the upstream does not exist, or there is none. */
  ahead: number | null
  behind: number | null
  /** The number of files with changes. Null: the app cannot count them safely. */
  changes: number | null
  remote: GitRemote | null
  /** Why Git cannot read the repository. The other values are then empty. */
  problem: string | null
  run: GitRun | null
}

export interface GitView {
  /** False: Git is not on this computer (GIT-1). */
  installed: boolean
  states: GitState[]
}

export interface CloneInput {
  url: string
  branch: string | null
  /** The new folder. */
  root: string
}

/** The folder that Git would make for this address. */
export function repositoryName(url: string): string {
  const path = url.trim().replace(/[?#].*$/, '').replace(/[/\\]+$/, '').replace(/\.git$/, '')
  return path.split(/[/\\:]/).pop() ?? ''
}

const SCP = /^(?:[^@/\s]+@)?([^:/\\\s]{2,}):(?!\/\/)(.+)$/

/** The address of the page of a repository, or null. It has no user name, password or port of SSH. */
export function webAddress(remote: string): string | null {
  const scp = SCP.exec(remote)
  const text = scp ? `ssh://${scp[1]}/${scp[2]!.replace(/^\/+/, '')}` : remote
  if (!URL.canParse(text)) return null
  const url = new URL(text)
  const ssh = ['ssh:', 'git+ssh:', 'git:'].includes(url.protocol)
  if (!url.hostname || !(ssh || url.protocol === 'https:' || url.protocol === 'http:')) return null
  // `ssh.dev.azure.com` has other paths, and a name without a dot is an alias in the SSH config.
  if (ssh && (/^ssh\./.test(url.hostname) || !url.hostname.includes('.'))) return null
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '')
  const host = ssh ? url.hostname : url.host
  return `${url.protocol === 'http:' ? 'http' : 'https'}://${host}${path}`
}

/** An address can contain a password or a token. */
export function withoutPassword(remote: string): string {
  return remote.replace(/^([a-z][a-z+.-]*:\/\/)([^/@\s]*)@/i, (all, scheme: string, user: string) => {
    const web = /^https?:/i.test(scheme)
    if (user.includes(':')) return `${scheme}${web ? '' : `${user.split(':')[0]}@`}`
    return web ? scheme : all
  })
}
