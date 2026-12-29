// What the user must still set up, or repair, on the system (APP-21).
import type { Leftover } from './rpc/Leftover'
import type { PathStatus } from './rpc/PathStatus'
import type { TrustStatusResult } from './rpc/TrustStatusResult'
import type { SystemDependency } from './runtimes'
import type { Settings } from './settings'
import type { RouterStatus, SystemStatus } from './status'

export type SystemProblem = 'helper' | 'hosts' | 'ports' | 'ca' | 'path' | 'dependency' | 'leftovers'

export interface SystemView {
  /** Null while it is not known. */
  system: SystemStatus | null
  trust: TrustStatusResult | null
  path: PathStatus | null
  sysdeps: readonly SystemDependency[]
  leftovers: readonly Leftover[]
  router: RouterStatus
  network: Settings['network']
}

/** Windows 11 also has the version 10.0, with a higher build number. `release`: from `os.release()`. */
export const isWindows10 = (platform: string, release: string): boolean => platform === 'win32' && Number(release.split('.')[2]) < 22_000

/** The router runs, but not on the ports of the settings (SYS-5). */
export const otherPorts = ({ router, network }: Pick<SystemView, 'router' | 'network'>): boolean =>
  router.state === 'running' && (router.http !== network.http_port || router.https !== network.https_port)

/** No store trusts the CA, so each browser shows a warning (TLS-13). */
export const isUntrusted = (trust: TrustStatusResult | null): boolean => trust !== null && !trust.stores.some((s) => s.state === 'trusted')

/** One entry for each cause: without the helper, the hosts file and the ports cannot be right. */
export function systemProblems(view: SystemView): SystemProblem[] {
  const { system, network } = view
  const helper = system?.helper
  const hosts = system?.hosts.state
  const noHelper = !!helper && !helper.installed && (network.hosts_file || hosts === 'denied' || otherPorts(view))
  const badHelper = !!helper?.installed && (!helper.responding || helper.outdated)
  const problems: SystemProblem[] = []
  if (noHelper || badHelper) problems.push('helper')
  if (hosts === 'changed' || hosts === 'failed' || (hosts === 'denied' && !noHelper && !badHelper)) problems.push('hosts')
  if (otherPorts(view) && !noHelper && !badHelper) problems.push('ports')
  if (isUntrusted(view.trust)) problems.push('ca')
  if (view.path?.state === 'changed' || view.path?.before.length) problems.push('path')
  if (view.sysdeps.some((d) => !d.ok)) problems.push('dependency')
  if (view.leftovers.length) problems.push('leftovers')
  return problems
}
