import { describe, expect, it } from 'vitest'
import type { HelperStatus } from '@shared/rpc/HelperStatus'
import type { PathState } from '@shared/rpc/PathState'
import type { TrustState } from '@shared/rpc/TrustState'
import { settingsSchema } from '@shared/settings'
import type { HostsStatus } from '@shared/status'
import { isWindows10, systemProblems, type SystemView } from '@shared/system'

const HELPER: HelperStatus = { installed: true, responding: true, outdated: false, other_user: false }
const network = settingsSchema.parse({ schema: 1 }).network

const view = (o: { helper?: Partial<HelperStatus> | null; hosts?: HostsStatus['state']; trust?: TrustState[]; http?: number; manage?: boolean }): SystemView => ({
  system: { helper: o.helper === null ? null : { ...HELPER, ...o.helper }, hosts: { state: o.hosts ?? 'ok', missing: [], detail: null } },
  trust: { ca: null, stores: (o.trust ?? ['trusted']).map((state) => ({ store: 'system', state, earlier: false })) },
  path: null,
  sysdeps: [],
  leftovers: [],
  router: { state: 'running', http: o.http ?? 80, https: 443, detail: null },
  network: { ...network, hosts_file: o.manage ?? true },
})

describe('systemProblems', () => {
  it('is empty when all is ready or not known', () => {
    expect(systemProblems(view({}))).toEqual([])
    expect(systemProblems(view({ helper: null }))).toEqual([])
    expect(systemProblems({ ...view({}), system: null, trust: null })).toEqual([])
  })

  it('counts a missing helper one time, with its effects on the hosts file and the ports', () => {
    expect(systemProblems(view({ helper: { installed: false }, hosts: 'denied', http: 8080 }))).toEqual(['helper'])
    expect(systemProblems(view({ helper: { responding: false }, http: 8080 }))).toEqual(['helper'])
    expect(systemProblems(view({ helper: { outdated: true } }))).toEqual(['helper'])
  })

  it('does not ask for the helper when nothing needs it', () => {
    expect(systemProblems(view({ helper: { installed: false }, manage: false, hosts: 'off' }))).toEqual([])
    expect(systemProblems(view({ helper: { installed: false }, manage: false, hosts: 'off', http: 8080 }))).toEqual(['helper'])
  })

  it('counts commands in a terminal that are not the ones of Webstack', () => {
    const path = (state: PathState, before: string[] = []): SystemView => ({ ...view({}), path: { state, files: [], before: before.map((p) => ({ command: 'php', path: p })) } })
    expect([path('off'), path('on'), path('changed'), path('on', ['/usr/bin/php'])].map((v) => systemProblems(v).length)).toEqual([0, 0, 1, 1])
  })

  it('counts software that is missing or too old', () => {
    const vc = { id: 'vcruntime', name: 'Visual C++', version: null, minimum: '14.44', ok: false, needed_by: [] }
    expect(systemProblems({ ...view({}), sysdeps: [vc] })).toEqual(['dependency'])
    expect(systemProblems({ ...view({}), sysdeps: [{ ...vc, ok: true }] })).toEqual([])
  })

  it('counts servers of an earlier run', () => {
    expect(systemProblems({ ...view({}), leftovers: [{ pid: 1, program: 'nginx' }] })).toEqual(['leftovers'])
  })

  it('finds a changed hosts file, other ports and a CA that no store trusts', () => {
    expect(systemProblems(view({ hosts: 'changed', http: 8080, trust: ['not-trusted', 'unavailable'] }))).toEqual(['hosts', 'ports', 'ca'])
    expect(systemProblems(view({ trust: ['not-trusted', 'trusted'] }))).toEqual([])
  })
})

it.each([['win32', '10.0.19045', true], ['win32', '10.0.22000', false], ['win32', '10.0.26200', false], ['linux', '6.12.0', false], ['darwin', '25.1.0', false]] as const)(
  'Windows 10: %s %s is %s', (platform, release, is) => expect(isWindows10(platform, release)).toBe(is))
