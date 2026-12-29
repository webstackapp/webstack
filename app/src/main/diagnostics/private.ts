// Removes personal data and secrets from the diagnostics.
import type { Project } from '@shared/project'
import type { Instance } from '@shared/service'

export interface Private {
  home: string
  /** Name of the account on this computer. */
  user: string
  /** Name of the computer. */
  computer: string
  projects: readonly Project[]
  instances: readonly Instance[]
}

/** Values that tell nothing, and that many lines of a log contain for a different reason. */
const ORDINARY = /^(.{1,3}|\d{1,5}|true|false|null|debug|info|notice|warn|warning|error|local|localhost|test|testing|development|staging|production)$/i

const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
/** No letter comes before or after it, so the user "dev" does not change the word "device". */
const word = (text: string): string => `(?<!\\p{L})${escape(text)}(?!\\p{L})`

/** Programs write a path of Windows with `\`, `/` or `\\`. */
const path = (text: string): string => text.split(/[\\/]+/).filter(Boolean).map(escape).join('[\\\\/]+')

function secrets({ projects, instances }: Pick<Private, 'projects' | 'instances'>): string[] {
  const variables = projects
    .flatMap((p) => [...p.env, ...p.commands.flatMap((c) => c.env)])
    .filter((v) => v.value.trim() !== '' && (v.secret || !ORDINARY.test(v.value)))
  const accounts = [...projects.flatMap((p) => p.services.map((s) => s.account)), ...instances.flatMap((i) => i.kept)]
  const passwords = [...accounts.map((a) => a?.password), ...instances.map((i) => i.admin_password)]
  return [...variables.map((v) => v.value), ...passwords.filter((p) => !!p).map((p) => p!)]
}

export function cleaner(p: Private): (text: string) => string {
  const longestFirst = (a: string, b: string): number => b.length - a.length
  const steps: [source: string, to: string][] = []
  const add = (list: string[], pattern: (text: string) => string, to: string): void => {
    for (const text of [...new Set(list)].filter(Boolean).sort(longestFirst)) steps.push([pattern(text), to])
  }
  add(secrets(p), (s) => (s.length < 8 ? word(s) : escape(s)), '<value>')
  // The password of an address, also of one that the app does not know.
  steps.push(['(?<=\\w:\\/\\/)[^\\s/@]+@', '<login>@'])
  const root = (text: string): string => (/^[\\/]/.test(text) ? `[\\\\/]+${path(text)}` : path(text))
  add(p.projects.map((x) => x.root), root, '<project folder>')
  add([p.home], root, '~')
  // The home folder of a different account, or a different form of the path.
  steps.push(['(?<=(?:[\\\\/]Users|[\\\\/]home)[\\\\/]+)[^\\\\/\\s"\':]+', '<user>'])
  // The name of the computer often contains the one of the user, or the other way around.
  const names = [
    ...[p.user, p.home.split(/[\\/]/).at(-1) ?? ''].map((name) => ({ name, to: '<user>' })),
    ...[p.computer, p.computer.split('.')[0] ?? ''].filter((name) => name !== 'localhost').map((name) => ({ name, to: '<computer>' })),
  ]
  for (const { name, to } of names.sort((a, b) => longestFirst(a.name, b.name))) add([name], word, to)

  const compiled = steps.map(([source, to]) => [new RegExp(source, 'giu'), to] as const)
  return (text) => compiled.reduce((t, [pattern, to]) => t.replace(pattern, () => to), text)
}

/** Cleans each text in a value. */
export function cleanAll(value: unknown, clean: (text: string) => string): unknown {
  if (typeof value === 'string') return clean(value)
  if (Array.isArray(value)) return value.map((v) => cleanAll(v, clean))
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanAll(v, clean)]))
}
