// Certificates of projects and the trust in the local CA (functional spec 9,
// architecture.md 10). The companion makes the files. This class decides when.
import { EventEmitter } from 'node:events'
import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { allHostnames, type Project } from '@shared/project'
import { AppError } from '@shared/result'
import type { CaBundleResult } from '@shared/rpc/CaBundleResult'
import type { CaInfo } from '@shared/rpc/CaInfo'
import type { CertIssued } from '@shared/rpc/CertIssued'
import type { StoreStatus } from '@shared/rpc/StoreStatus'
import type { TrustStatusResult } from '@shared/rpc/TrustStatusResult'
import type { TrustStore } from '@shared/rpc/TrustStore'
import type { CertificateStatus, TrustView } from '@shared/status'
import type { Builds } from '../builds'
import { CompanionError } from '../companion/client'
import { explain } from '../system/system'
import type { PhpBuild } from '../config/php'
import type { ProjectRegistry } from '../projects/registry'
import { writeChanged } from '../runtime/files'
import type { Companion, Trust } from '../runtime/runner'
import type { DataFolder } from '../storage/data-folder'

/** Timers stop while the computer sleeps, so this is shorter than a day. */
const CHECK_MS = 6 * 60 * 60 * 1000

export interface CertificatesOptions {
  companion: Companion
  data: DataFolder
  projects: ProjectRegistry
  builds: Builds
  /** The part of `Router` that this class uses. */
  routes: { sync(force: boolean): Promise<void> }
  /** Installs a package of the catalog, and waits for it. */
  installTool: (id: string) => Promise<void>
  /** `NODE_EXTRA_CA_CERTS` of the system. */
  nodeCa?: string | undefined
}

/** `issued`: a project has a new certificate, and the router uses it. */
export class Certificates extends EventEmitter<{ status: [CertificateStatus[]]; issued: [id: string] }> {
  private readonly states = new Map<string, CertificateStatus>()
  private last: Promise<unknown> = Promise.resolve()
  private next: Promise<void> | null = null

  constructor(private readonly o: CertificatesOptions) {
    super()
    o.projects.on('change', () => void this.check())
    setInterval(() => void this.check(), CHECK_MS).unref()
  }

  statuses(): CertificateStatus[] {
    return [...this.states.values()]
  }

  /**
   * Gives each project with HTTPS on a good certificate, also when it is
   * stopped: the router needs one for the "stopped" page (WEB-7). Calls that
   * wait use one check. It never fails; the status has the problems.
   */
  check(): Promise<void> {
    this.next ??= this.queue(async () => {
      this.next = null
      const before = JSON.stringify(this.statuses())
      const wanted = this.o.projects.all().filter((p) => p.https !== 'off')
      for (const id of this.states.keys()) if (!wanted.some((p) => p.id === id)) this.states.delete(id)
      const issued: string[] = []
      for (const p of wanted) {
        // The status keeps the message of an error.
        if (await this.issue(p, false).catch(() => false)) issued.push(p.id)
      }
      if (JSON.stringify(this.statuses()) !== before) this.emit('status', this.statuses())
      if (issued.length > 0) await this.o.routes.sync(true)
      for (const id of issued) this.emit('issued', id)
    })
    return this.next
  }

  /** A new certificate, also when the current one is good. */
  reissue(id: string): Promise<CertificateStatus> {
    return this.queue(async () => {
      const project = this.o.projects.get(id)
      if (project.https === 'off') throw new AppError('INVALID', 'HTTPS is off for this project.')
      try {
        await this.issue(project, true)
      } finally {
        this.emit('status', this.statuses())
      }
      await this.o.routes.sync(true)
      this.emit('issued', id)
      return this.states.get(id)!
    })
  }

  /** The settings that make PHP and Node trust the local CA. A project also starts without them. */
  async trust(php: PhpBuild | null): Promise<Trust> {
    const base = php?.cafile
    try {
      const ca = await this.ca()
      const { path } = await this.o.companion.call<CaBundleResult>('ca.bundle', base ? { base } : {})
      return { cafile: path ?? base ?? null, env: { NODE_EXTRA_CA_CERTS: await this.nodeCa(ca) } }
    } catch (e) {
      console.error(`The project does not trust the local CA. ${(e as Error).message}`)
      return { cafile: base ?? null, env: {} }
    }
  }

  /** The file for Node, which reads only one: the local CA, and the certificates that the system gives to Node. */
  private async nodeCa({ cert_path }: CaInfo): Promise<string> {
    if (!this.o.nodeCa) return cert_path
    try {
      const [system, own] = [await readFile(this.o.nodeCa, 'utf8'), await readFile(cert_path, 'utf8')]
      // The user can give the local CA to all programs of the system.
      if (system.includes(own.trim())) return this.o.nodeCa
      const path = join(dirname(cert_path), 'node-ca.pem')
      await writeChanged({ [path]: `${system.trimEnd()}\n${own}` })
      return path
    } catch (e) {
      // Node also ignores a file that it cannot read.
      console.error(`NODE_EXTRA_CA_CERTS of the system was not used. ${(e as Error).message}`)
      return cert_path
    }
  }

  /** The local CA. The first call makes it. */
  ca(): Promise<CaInfo> {
    return this.call('ca.ensure', {})
  }

  async trustStatus(): Promise<TrustView> {
    const status = await this.call<TrustStatusResult>('trust.status', this.tool())
    return { ...status, node_ca: status.ca && (await this.nodeCa(status.ca)) }
  }

  /** Makes the CA first, if there is none. The databases of the browsers can need `certutil`. */
  async install(store: TrustStore): Promise<StoreStatus> {
    if (store === 'nss-chrome' || store === 'firefox-profiles') {
      // Without a CA, the status does not say what a store needs.
      await this.ca()
      const { stores } = await this.trustStatus()
      if (stores.find((s) => s.store === store)?.state === 'needs-certutil') await this.o.installTool('certutil')
    }
    return this.call('trust.install', { store, ...this.tool() })
  }

  remove(store: TrustStore): Promise<StoreStatus> {
    return this.call('trust.remove', { store, ...this.tool() })
  }

  private tool(): { certutil?: string } {
    const certutil = this.o.builds.certutil()
    return certutil ? { certutil } : {}
  }

  /** Returns true if the certificate is new. */
  private async issue(project: Project, force: boolean): Promise<boolean> {
    const { id } = project
    try {
      const r = await this.call<CertIssued>('cert.issue', { name: id, hostnames: allHostnames(project), force })
      if (!this.o.projects.all().some((p) => p.id === id)) {
        // The user removed the project at the same time.
        this.states.delete(id)
        await rm(this.o.data.projectCerts(id), { recursive: true, force: true })
        return false
      }
      this.states.set(id, { id, not_after: r.not_after, problem: null })
      return r.issued
    } catch (e) {
      this.states.set(id, { id, not_after: this.states.get(id)?.not_after ?? null, problem: (e as Error).message })
      throw e
    }
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.last.then(work)
    this.last = run.catch(() => undefined)
    return run
  }

  private async call<T>(method: string, params: unknown): Promise<T> {
    try {
      return await this.o.companion.call<T>(method, params)
    } catch (e) {
      const cancelled = e instanceof CompanionError && e.rpc.data.code === 'CANCELLED'
      throw new AppError(cancelled ? 'CANCELLED' : 'COMPANION', explain(e as Error))
    }
  }
}
