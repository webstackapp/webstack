import { release } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron'
import type { AppInfo, IpcChannel, IpcInvokeMap, MoveChannel } from '@shared/ipc'
import type { Detection } from '@shared/detect'
import type { Project } from '@shared/project'
import { isWindows10 } from '@shared/system'
import { AppError, type Result } from '@shared/result'
import { servicePackage } from '@shared/service'
import type { ExternalApps } from '../apps/apps'
import type { RuntimeManager } from '../catalog/runtimes'
import { companionInfo } from '../companion/info'
import type { Certificates } from '../certs/certificates'
import { cloneCommand, type Repositories } from '../git/repositories'
import { isCloned } from '../git/state'
import { exportCa } from '../certs/export'
import { chooseExport, chooseImport, openClient } from '../services/dialogs'
import type { Core } from '../core'
import { setStartAtLogin, startsAtLogin } from '../desktop/login-item'
import { chooseDiagnostics } from '../diagnostics/dialog'
import type { Diagnostics } from '../diagnostics/diagnostics'
import type { ConfigFiles } from '../editor/files'
import type { EditorWindows } from '../editor/windows'
import type { Licences } from '../licences'
import { LogReader } from '../logs/reader'
import { detect, differences, type Preferred } from '../projects/detect'
import { duplicate } from '../projects/duplicate'
import { openProject } from '../projects/open'
import type { BlockedMail } from '../runtime/blocked-mail'
import type { CustomExtensions } from '../runtime/custom-extensions'
import type { Router } from '../runtime/router'
import type { VersionFiles } from '../projects/version-files'
import type { HotFiles } from '../projects/hot-file'
import type { ProjectRunner } from '../runtime/runner'
import type { Services } from '../services/services'
import type { CommandPath } from '../shims/command-path'
import { diskUse } from '../storage/disk'
import type { DataMove } from '../storage/data-move'
import type { FirstFolder } from '../storage/first-folder'
import type { Checks } from '../system/checks'
import type { System } from '../system/system'
import { openElectronLicences } from '../window'
import { chooseExtension } from './extension-dialog'

/** The window of the move has its own handlers (desktop/move.ts). */
type CoreChannel = Exclude<IpcChannel, MoveChannel>

type Handler<C extends IpcChannel> = (
  event: IpcMainInvokeEvent,
  ...args: IpcInvokeMap[C]['args']
) => Promise<IpcInvokeMap[C]['result']> | IpcInvokeMap[C]['result']

async function result<T>(work: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await work() }
  } catch (e) {
    if (e instanceof AppError) return { ok: false, error: { code: e.code, message: e.message } }
    throw e
  }
}

/** PHP can use the old files until it starts again. */
const applyExtensions = (runner: ProjectRunner, extensions: CustomExtensions, id: string): void =>
  void runner.apply(id).then(() => extensions.clean(id)).catch(() => undefined)

/** One handler per channel. The type makes a missing channel a compile error. */
/** The lines that the user selected for new projects. */
const defaultLines = (core: Core): Preferred => {
  const { php_line, node_line } = core.settings.get().defaults
  return { php: php_line, node: node_line }
}

/** What is in the folder of a project now. A version that the folder permits is not a difference. */
export function detectAgain(core: Core, runtimes: RuntimeManager, project: Project): Promise<Detection> {
  const { php, node } = defaultLines(core)
  return detect(project.root, runtimes.available(), { php: project.php?.line ?? php, node: project.node?.line ?? node })
}

/** The parts of the app that answer the renderer. */
export interface Parts {
  core: Core
  firstFolder: FirstFolder
  dataMove: DataMove
  apps: ExternalApps
  git: Repositories
  versions: VersionFiles
  hotFiles: HotFiles
  /** Opens the terminal of a project, and runs a command there. */
  terminal: (project: string, command?: string[]) => Promise<null>
  runner: ProjectRunner
  router: Router
  system: System
  runtimes: RuntimeManager
  licences: Licences
  certs: Certificates
  configs: ConfigFiles
  editors: EditorWindows
  services: Services
  blockedMail: BlockedMail
  extensions: CustomExtensions
  commandPath: CommandPath
  checks: Checks
  diagnostics: Diagnostics
}

const createHandlers = (
  { core, firstFolder, dataMove, apps, git, versions, hotFiles, terminal, runner, router, system, runtimes, licences, certs, configs, editors, services, blockedMail, extensions, commandPath, checks, diagnostics }: Parts,
  logs: LogReader,
): { [C in CoreChannel]: Handler<C> } => ({
  'app:info': async (): Promise<AppInfo> => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform as AppInfo['platform'],
    arch: process.arch,
    windows_10: isWindows10(process.platform, release()),
    appimage: app.isPackaged && !!process.env['APPIMAGE'],
    data_folder: core.data.path,
    data_folder_open: await firstFolder.open(),
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  }),
  'data-folder:check': (_e, path) => result(() => firstFolder.check(path)),
  'data-folder:use': (_e, path) => result(() => firstFolder.use(path).then(() => null)),
  'data-folder:reveal': () => (shell.showItemInFolder(core.data.settings), null),
  'data-folder:check-move': (_e, path) => result(() => dataMove.check(path)),
  'data-folder:move': (_e, path) => result(() => dataMove.start(path).then(() => null)),
  'disk:use': async () => ({ ...(await diskUse(core.data)), movable: !dataMove.fixed, old: await dataMove.old() }),
  'disk:clear-downloads': () => result(() => runtimes.clearCache().then(() => null)),
  'companion:info': () => companionInfo(),
  'settings:get': () => core.settings.get(),
  'settings:update': (_e, patch) =>
    result(async () => {
      const settings = await core.settings.update(patch)
      nativeTheme.themeSource = settings.general.theme
      if (patch.network) void system.sync()
      return settings
    }),
  'login-item:get': () => startsAtLogin(),
  'login-item:set': (_e, on) => result(() => setStartAtLogin(on).then(() => null)),
  'projects:list': async () => {
    const projects = await core.projects.list()
    for (const { project, folder_missing } of projects) if (!folder_missing) runner.found(project.id, 'folder')
    return { projects, problems: core.projects.problems() }
  },
  'projects:create': (_e, project) => result(() => core.projects.create(project)),
  'projects:duplicate': (_e, id, input) => result(() => duplicate({ ...core, services }, id, input)),
  'projects:update': (_e, id, patch) =>
    result(async () => {
      const project = await core.projects.update(id, patch)
      // The status tells the UI if the new settings do not work.
      void runner.apply(id)
      return project
    }),
  'projects:relocate': (_e, id, root) => result(() => runner.relocate(id, root)),
  'projects:extensions': (_e, id) => runner.extensions(id),
  'extensions:add': (e, id) =>
    result(async () => {
      const files = await chooseExtension(e.sender)
      if (!files) return false
      await extensions.add(id, files)
      applyExtensions(runner, extensions, id)
      return true
    }),
  'extensions:switch': (_e, id, extension, on) =>
    result(async () => {
      await extensions.switch(id, extension, on)
      applyExtensions(runner, extensions, id)
      return null
    }),
  'extensions:remove': (_e, id, extension) =>
    result(async () => {
      await extensions.remove(id, extension)
      applyExtensions(runner, extensions, id)
      return null
    }),
  'apps:list': () => apps.found(),
  'projects:edit': (_e, id) => result(() => apps.openFolder(core.projects.get(id).root)),
  'projects:git-client': (_e, id) => result(() => apps.openGitClient(core.projects.get(id).root)),
  'projects:terminal': (_e, id) => result(() => terminal(id)),
  'git:view': () => git.view(),
  'git:refresh': (_e, id) => git.refreshOne(id).then(() => null),
  'git:run': (_e, id, action) =>
    result(async () => {
      git.start(id, action)
      return null
    }),
  'git:cancel': (_e, id) => {
    git.cancel(id)
    return null
  },
  'git:terminal': (_e, id) => result(async () => terminal(id, git.lastCommand(id))),
  'git:open-remote': (_e, id) =>
    result(async () => {
      const web = git.view().states.find((s) => s.project === id)?.remote?.web
      if (!web) throw new AppError('NOT_FOUND', 'The repository has no remote with a web page.')
      await shell.openExternal(web)
      return null
    }),
  'git:init': (_e, id) => result(() => git.init(id).then(() => null)),
  'git:clone': (_e, input) => result(() => git.clone(input)),
  'git:cancel-clone': () => {
    git.cancelClone()
    return null
  },
  'git:check-clone': (_e, root) =>
    result(async () => {
      if (!(await isCloned(root))) throw new AppError('NOT_FOUND', 'The clone is not complete. Wait for the end of the command in the terminal.')
      return null
    }),
  'git:clone-terminal': (_e, input) =>
    result(async () => apps.openTerminal({ folder: await git.cloneFolder(input.root), path: [], env: {}, command: cloneCommand(input) }, join(core.data.run, 'terminal'))),
  'projects:edit-error': (_e, id) =>
    result(async () => {
      const error = runner.status(id).config_error
      if (!error?.file) throw new AppError('NOT_FOUND', 'The project has no config error now.')
      return apps.openFile({ path: error.file, line: error.line ?? undefined })
    }),
  'projects:remove': (_e, id, drop = {}) =>
    result(async () => {
      editors.closeProject(id)
      await runner.stop(id)
      // If a database cannot be deleted, the project stays, and the user can try again.
      for (const { instance } of core.projects.get(id).services) await services.detach(id, instance, drop[instance] ?? [])
      await runner.remove(id)
      return null
    }),
  'projects:statuses': () => runner.statuses(),
  'projects:start': (_e, id) => result(() => runner.start(id).then(() => null)),
  'projects:stop': (_e, id) => result(() => runner.stop(id).then(() => null)),
  'projects:restart': (_e, id) => result(() => runner.restart(id).then(() => null)),
  'projects:dismiss-mail': (_e, id) => blockedMail.clear(id).then(() => null),
  'commands:start': (_e, project, id) => result(() => runner.commands.start(project, id).then(() => null)),
  'commands:allow-builds': (_e, project, id) => result(() => runner.commands.start(project, id, true).then(() => null)),
  'commands:stop': (_e, project, id) => result(() => runner.commands.stop(project, id).then(() => null)),
  'commands:restart': (_e, project, id) => result(() => runner.commands.restart(project, id).then(() => null)),
  'projects:validate': (_e, id) => result(() => runner.validate(id)),
  'projects:set-manual': (_e, id, manual) => result(() => runner.setManual(id, manual)),
  'config:edit': (_e, owner, file) => result(() => editors.open(owner, file).then(() => null)),
  'config:read': (_e, owner, file) => result(() => configs.read(owner, file)),
  'config:save': (_e, owner, file, text, base) => result(() => configs.save(owner, file, text, base)),
  'config:compare': (_e, project) => result(() => configs.compare(project)),
  'config:open': (_e, owner, file) => result(async () => apps.openFile({ path: await configs.path(owner, file) })),
  'config:reveal': (_e, owner, file) =>
    result(async () => {
      shell.showItemInFolder(await configs.path(owner, file))
      return null
    }),
  'projects:start-all': () => runner.startAll().then(() => null),
  'router:status': () => router.status(),
  'router:restart': async () => {
    const before = JSON.stringify(router.ports())
    await router.restart()
    // The project servers know the public ports.
    if (JSON.stringify(router.ports()) !== before) for (const p of core.projects.all()) void runner.apply(p.id)
    return null
  },
  'logs:sources': (_e, project) => logs.sources(project),
  'logs:read': (_e, project, source, cursor) => logs.read(project, source, cursor),
  'logs:open': (_e, project, source) => result(async () => apps.openFile({ path: logs.path(project, source) })),
  'logs:reveal': (_e, project, source) =>
    result(async () => {
      shell.showItemInFolder(logs.path(project, source))
      return null
    }),
  'licences:list': () => licences.view(),
  'licences:open': (_e, pkg, version, revision) =>
    result(async () => {
      const notices = licences.notices(pkg, version, revision)
      if ('page' in notices) await shell.openExternal(notices.page)
      else shell.showItemInFolder(notices.folder)
      return null
    }),
  'licences:electron': () => result(async () => (await openElectronLicences(), null)),
  'runtimes:list': () => runtimes.view(),
  'runtimes:check': () => runtimes.check().then(() => null),
  'runtimes:install': (_e, pkg, line, options) => result(async () => (runtimes.install(pkg, line, options), null)),
  'projects:prepare': (_e, id, tasks) =>
    result(async () => {
      await runtimes.installForAndWait(id, { sysdeps: true })
      // The next task can need the files of the task before it.
      for (const task of tasks) if (!(await runner.commands.run(id, task))) break
      return null
    }),
  'runtimes:install-for': (_e, project, options) => result(async () => (runtimes.installFor(project, options), null)),
  'runtimes:install-sysdep': (_e, id, options) => result(async () => (runtimes.installSysdep(id, options), null)),
  'runtimes:uninstall': (_e, pkg, line) => result(() => runtimes.uninstall(pkg, line).then(() => null)),
  'services:list': () => services.refresh(),
  'services:propose': (_e, project, input) => services.proposeDatabase(project, input),
  'services:attach': (_e, project, input) =>
    result(async () => {
      const { id } = await services.attach(project, input)
      if (input.service === 'mailpit') await blockedMail.clear(project)
      void runner.apply(project)
      return id
    }),
  'services:add': (_e, service, line) => result(() => services.add(service, line).then((i) => i.id)),
  'services:detach': (_e, project, id, drop) =>
    result(async () => {
      await services.detach(project, id, drop)
      void runner.apply(project)
      return null
    }),
  'services:move': (_e, project, id, target) =>
    result(async () => {
      await runtimes.installAndWait(servicePackage(core.instances.get(id).service, process.platform), target.line, { sysdeps: true })
      const { id: other } = await services.move(project, id, target)
      void runner.apply(project)
      return other
    }),
  'services:use-copy': (_e, project, id, other) =>
    result(async () => {
      await services.useCopy(project, id, other)
      void runner.apply(project)
      return null
    }),
  'services:delete-copy': (_e, project, id, other) => result(() => services.deleteCopy(project, id, other).then(() => null)),
  'services:start': (_e, id) => result(() => services.start(id).then(() => null)),
  'services:stop': (_e, id) => result(() => services.stop(id).then(() => null)),
  'services:restart': (_e, id) => result(() => services.restart(id).then(() => null)),
  'services:pin': (_e, id, pinned) => result(() => services.pin(id, pinned).then(() => null)),
  'services:set-port': (_e, id, port) =>
    result(async () => {
      await services.setPort(id, port)
      // PHP knows the port of Mailpit.
      for (const p of services.users(id)) void runner.apply(p.id)
      return null
    }),
  'services:delete': (_e, id, name) => result(() => services.delete(id, name).then(() => null)),
  'services:add-database': (_e, project, id, name) => result(() => services.addDatabase(project, id, name).then(() => null)),
  'services:drop-database': (_e, id, name) => result(() => services.dropDatabase(id, name).then(() => null)),
  'services:import': (e, id, name) =>
    result(async () => {
      const file = await chooseImport(e.sender, name)
      if (file) await services.importFile(id, name, file)
      return file
    }),
  'services:export': (e, id, name) =>
    result(async () => {
      const file = await chooseExport(e.sender, name, app.getPath('downloads'))
      if (file) await services.exportFile(id, name, file)
      return file
    }),
  'services:open-client': (_e, id, name) => result(() => openClient(services, core.settings, id, name)),
  'services:reveal': (_e, id) =>
    result(async () => {
      shell.showItemInFolder(core.data.instanceData(core.instances.get(id).id))
      return null
    }),
  'services:inbox': (_e, id) =>
    result(async () => {
      await shell.openExternal(`http://127.0.0.1:${core.instances.get(id).web_port}/`)
      return null
    }),
  'downloads:list': () => runtimes.downloads(),
  'downloads:cancel': (_e, id) => runtimes.cancel(id).then(() => null),
  'downloads:retry': (_e, id) => result(async () => (runtimes.retry(id), null)),
  'downloads:clear': () => (runtimes.clear(), null),
  'certs:status': () => certs.statuses(),
  'certs:reissue': (_e, id) => result(() => certs.reissue(id)),
  'trust:status': () => result(() => certs.trustStatus()),
  'trust:install': (_e, store) => result(() => certs.install(store)),
  'trust:remove': (_e, store) => result(() => certs.remove(store)),
  'trust:export': (e) => result(() => exportCa(certs, e.sender)),
  'system:status': () => system.refresh(),
  'system:install': () =>
    result(async () => {
      await system.install()
      // The project servers know the public ports.
      if (await router.retryPorts()) for (const p of core.projects.all()) void runner.apply(p.id)
      return null
    }),
  'system:uninstall': () =>
    result(async () => {
      await system.uninstall()
      if (await router.leaveHelper()) for (const p of core.projects.all()) void runner.apply(p.id)
      return null
    }),
  'system:repair': () => system.sync(true).then(() => system.status()),
  'path:status': () => result(() => commandPath.status()),
  'path:install': () => result(() => commandPath.install().then(() => null)),
  'path:remove': () => result(() => commandPath.remove().then(() => null)),
  'system:checks': () => checks.read(),
  'system:stop-leftovers': () => result(() => checks.stopLeftovers().then(() => null)),
  'diagnostics:prepare': () => diagnostics.prepare(),
  'diagnostics:save': (e) =>
    result(async () => {
      const file = await chooseDiagnostics(e.sender, app.getPath('downloads'))
      if (file) await diagnostics.save(file)
      return file
    }),
  'projects:stop-all': () => runner.stopAll().then(() => null),
  'projects:propose': (_e, from) => core.projects.propose(from, app.getPath('home')),
  'projects:detect': (_e, root) => result(() => detect(root, runtimes.available(), defaultLines(core))),
  'projects:differences': (_e, id) =>
    result(async () => {
      const project = core.projects.get(id)
      return differences(project, await detectAgain(core, runtimes, project), runner.extensions(id))
    }),
  'versions:list': () => versions.list(),
  'versions:ignore': (_e, id, field) => versions.ignore(id, field).then(() => null),
  'vite-http:list': () => hotFiles.list(),
  'vite-http:dismiss': (_e, id) => {
    hotFiles.dismiss(id)
    return null
  },
  'projects:open': (_e, id, hostname) =>
    result(async () => {
      await openProject(core.projects.get(id), router, hostname)
      return null
    }),
  'projects:reveal': (_e, id) =>
    result(async () => {
      shell.showItemInFolder(core.projects.get(id).root)
      return null
    }),
  'dialog:folder': async (event, title, start) => {
    const options: Electron.OpenDialogOptions = {
      title,
      // macOS shows no title.
      message: title,
      properties: ['openDirectory', 'createDirectory'],
      ...(start ? { defaultPath: start } : {}),
    }
    const window = BrowserWindow.fromWebContents(event.sender)
    const r = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
})

export function registerIpcHandlers(parts: Parts, isTrustedSender: (event: IpcMainInvokeEvent) => boolean): void {
  const handlers = createHandlers(parts, new LogReader(parts.core.data, parts.core.projects))
  for (const channel of Object.keys(handlers) as CoreChannel[]) {
    const handler = handlers[channel] as Handler<CoreChannel>
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error('untrusted sender')
      return handler(event, ...(args as []))
    })
  }
}
