// The licences of the app and of the installed builds (APP-36).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Library, LicencesView } from '@shared/licences'
import { AppError } from '@shared/result'
import { isInside, type InstalledBuild, type InstalledBuilds } from './catalog/installed'

/** Vite writes `identifier`, and scripts/licences.mjs `licence`. */
const librarySchema = z.object({
  name: z.string(),
  version: z.string(),
  identifier: z.string().nullish(),
  licence: z.string().nullish(),
  text: z.string().nullish(),
  url: z.string().nullish(),
})

/** Reads the lists that the build of the app wrote. Without `pnpm build`, one can be missing. */
async function libraries(files: string[]): Promise<Library[]> {
  const lists = await Promise.all(files.map((f) => readFile(f, 'utf8').then((s) => z.array(librarySchema).parse(JSON.parse(s))).catch(() => [])))
  const all = new Map(
    lists.flat().map(({ name, version, identifier, licence, text, url }) => [
      `${name} ${version}`,
      { name, version, licence: licence ?? identifier ?? null, text: text ?? null, url: url?.startsWith('https://') ? url : null },
    ]),
  )
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

export interface LicencesOptions {
  builds: InstalledBuilds
  /** The lists of the libraries. */
  files: string[]
  /** What the catalog says about a build that has no licences in its `build.json`. */
  catalog: (build: InstalledBuild) => { licences: string[]; notices: string | null } | null
}

/** Where the licence texts of a build are: a folder on this computer, or a page of the vendor. */
export type Notices = { folder: string } | { page: string }

export class Licences {
  constructor(private readonly o: LicencesOptions) {}

  async view(): Promise<LicencesView> {
    const builds = this.o.builds.all().map((b) => ({
      package: b.package, name: b.name, version: b.version, revision: b.revision,
      licences: this.known(b).licences,
      notices: this.find(b) !== null,
    }))
    return { libraries: await libraries(this.o.files), builds: builds.sort((a, b) => a.name.localeCompare(b.name)) }
  }

  notices(pkg: string, version: string, revision: number): Notices {
    const build = this.o.builds.all().find((b) => b.package === pkg && b.version === version && b.revision === revision)
    const found = build && this.find(build)
    if (!found) throw new AppError('NOT_FOUND', 'Webstack does not have the licence texts of this build.')
    return found
  }

  /** Builds of an earlier version of the app have no licences in their file. */
  private known(b: InstalledBuild): { licences: string[]; notices: string | null } {
    return b.licences.length ? b : (this.o.catalog(b) ?? b)
  }

  private find(b: InstalledBuild): Notices | null {
    const { notices } = this.known(b)
    if (notices === null) return null
    if (notices.startsWith('https://')) return { page: notices }
    return isInside(notices) ? { folder: join(b.path, notices) } : null
  }
}
