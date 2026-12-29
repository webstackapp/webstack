// Reads the state of a repository (GIT-4). This occurs without an action of
// the user, so Git must not start a program that the repository selects.
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { webAddress, withoutPassword, type GitRemote, type GitState } from '@shared/git'
import type { Git } from './git'
import { parseStatus } from './parse'

/** `.git` of the root, or the folder that it names in a worktree. Null: the root is not a repository. */
export async function gitFolder(root: string): Promise<string | null> {
  const path = join(root, '.git')
  const found = await stat(path).catch(() => null)
  if (!found) return null
  if (found.isDirectory()) return path
  const [, target] = /^gitdir: (.+)$/m.exec(await readFile(path, 'utf8').catch(() => '')) ?? []
  return target ? resolve(root, target.trim()) : null
}

/** The terminal of the user runs the clone, so only its files tell when it is done. */
export async function isCloned(root: string): Promise<boolean> {
  const has = (name: string): Promise<boolean> => stat(join(root, '.git', name)).then(() => true, () => false)
  // The last step of Git gives the index its name.
  if (await has('index')) return !(await has('index.lock'))
  // An empty repository has no index. Its last step is the branch in the config, which comes after the
  // references of a repository with commits.
  const config = await readFile(join(root, '.git', 'config'), 'utf8').catch(() => '')
  return config.includes('[branch "') && !(await has('packed-refs')) && !(await has('reftable'))
}

interface Config {
  remotes: Map<string, string>
  /** The repository itself has filters. Those run for `git status`. */
  filters: boolean
}

/** Text of `git config -z --show-scope`. */
export function parseConfig(text: string): Config {
  const config: Config = { remotes: new Map(), filters: false }
  const parts = text.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [scope, entry] = [parts[i]!, parts[i + 1]!]
    const end = entry.indexOf('\n')
    const [key, value] = end === -1 ? [entry, ''] : [entry.slice(0, end), entry.slice(end + 1)]
    const remote = /^remote\.(.+)\.url$/.exec(key)?.[1]
    if (remote === undefined) config.filters ||= scope === 'local' || scope === 'worktree'
    else if (!config.remotes.has(remote)) config.remotes.set(remote, value)
  }
  return config
}

function remoteOf({ remotes }: Config, upstream: string | null): GitRemote | null {
  const names = [...remotes.keys()]
  const name = names.find((n) => upstream?.startsWith(`${n}/`)) ?? names.find((n) => n === 'origin') ?? names[0]
  if (name === undefined) return null
  const url = remotes.get(name)!
  return { name, url: withoutPassword(url), web: webAddress(url) }
}

export type RepositoryState = Omit<GitState, 'project' | 'run'>

const EMPTY = { branch: null, commit: null, upstream: null, ahead: null, behind: null, changes: null, remote: null }

const STATUS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch', '--ignore-submodules=all']

/** Null: the root is not a repository. */
export async function readState(git: Git, root: string): Promise<RepositoryState | null> {
  if (!(await gitFolder(root))) return null
  try {
    const config = parseConfig(await git.read(root, ['config', '-z', '--show-scope', '--get-regexp', '^(filter\\..*\\.(clean|process)|remote\\..*\\.url)$'], 1))
    // Without files to compare, Git runs no filter.
    const status = parseStatus(await git.read(root, [...STATUS, ...(config.filters ? ['--untracked-files=no', '--', ':(top,literal).git'] : [])]))
    return { ...status, changes: config.filters ? null : status.changes, remote: remoteOf(config, status.upstream), problem: null }
  } catch (e) {
    return { ...EMPTY, problem: (e as Error).message }
  }
}
