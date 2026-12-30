// The core. It runs in the Electron main process.
import { constants, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { app, dialog, nativeTheme, powerMonitor, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { Project } from '@shared/project'
import { ExternalApps } from './apps/apps'
import { InstalledBuilds } from './catalog/installed'
import { RuntimeManager } from './catalog/runtimes'
import { Certificates } from './certs/certificates'
import { Git } from './git/git'
import { Repositories } from './git/repositories'
import { companionExe, createCompanion, startCompanion, stopCompanion } from './companion/info'
import { openCore } from './core'
import { followWindows } from './desktop/dock'
import { LastRunning } from './desktop/last-running'
import { dataFolderDialogs, loginWait, openDataFolder } from './desktop/data-folder-question'
import { AT_LOGIN, startedAtLogin } from './desktop/login-item'
import { MainWindow } from './desktop/main-window'
import { FolderMove, moveData } from './desktop/move'
import { NewVersion } from './desktop/new-version'
import { Notices } from './desktop/notices'
import { notify } from './desktop/notify'
import { askQuit, whatRuns } from './desktop/quit-question'
import { startAgain } from './desktop/restart'
import { AppTray } from './desktop/tray'
import { trayView } from './desktop/tray-menu'
import { WindowPlace } from './desktop/window-place'
import { Diagnostics } from './diagnostics/diagnostics'
import { ConfigFiles } from './editor/files'
import { EditorWindows } from './editor/windows'
import { detectAgain, registerIpcHandlers } from './ipc/handlers'
import { Licences } from './licences'
import { AppLog } from './logs/app-log'
import { CommandLine } from './cli'
import { openProject } from './projects/open'
import { VersionFiles } from './projects/version-files'
import { HotFiles } from './projects/hot-file'
import { BlockedMail } from './runtime/blocked-mail'
import { Router } from './runtime/router'
import { CustomExtensions } from './runtime/custom-extensions'
import type { ProjectEnvironment } from './runtime/environment'
import { ProjectRunner } from './runtime/runner'
import { StartButton } from './runtime/start-button'
import { CommandPath, packageProgram } from './shims/command-path'
import { Shims } from './shims/shims'
import { Services } from './services/services'
import { FirstFolder } from './storage/first-folder'
import { DataFolderChoice } from './storage/data-folder-choice'
import { DataMove } from './storage/data-move'
import { Checks } from './system/checks'
import { System } from './system/system'
import { focusWindow, isAppPage, stopSpellCheckDownload } from './window'

/** The app waits this long for the hosts file when it quits. */
const HOSTS_MS = 3000
/** The same for the servers. The companion ends a server that did not stop after 15 s. */
const SERVERS_MS = 20_000
/** The same for the files of the shims. A write after this would make the old data folder again. */
const SHIMS_MS = 5_000

/** The installer and the uninstaller for Windows start the app with this, to close the one that runs. */
const QUIT = '--quit'

/** The name of the app for the taskbar, notifications and login items of Windows. It is the `appId` of the installer. */
const APP_ID = 'dev.webstackapp.webstack'

/** The signal of systemd at the end of a session. */
const SIGTERM = constants.signals.SIGTERM

/** If the shutdown of the computer does not occur in this time, a quit asks again. */
const SHUTDOWN_MS = 60_000

/** A second start by macOS after a login comes in this time. */
const SECOND_START_S = 15

let main: MainWindow | null = null
let editors: EditorWindows | null = null
/** The window of the move, before the main window. */
let moving: BrowserWindow | null = null
let dataMove: DataMove | null = null
/** `asked`: the windows close, and an editor with unsaved changes can stop it. */
let quitting: 'no' | 'asked' | 'waits' | 'ready' = 'no'
let startsAgain = false
/** What stops with the app. The user can change their mind if there is something. */
let running: () => string[] = () => []
let question: 'no' | 'open' | 'not necessary' = 'no'
/** Closes the open question and shows it again, in front of the other windows. */
let askAgain: () => void = () => undefined
/** The user wanted to see the window while the question was open. */
let showsAfter = false

/** Waits, but not longer than the limit. */
function atMost(ms: number, work: Promise<unknown>): Promise<unknown> {
  return Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))])
}

function isTrustedSender({ sender, senderFrame }: IpcMainInvokeEvent): boolean {
  const known = main?.has(sender) || editors?.has(sender)
  return !!known && senderFrame !== null && isAppPage(senderFrame)
}

/** Quits without the question: the user or the system has decided. */
function quitNow(): void {
  question = 'not necessary'
  app.quit()
}

async function askFirst(names: string[]): Promise<void> {
  question = 'open'
  showsAfter = false
  let yes = false
  for (let again = true; again;) {
    const closing = new AbortController()
    const parent = main?.open ?? null
    // On macOS, a signal cannot close a question without a window.
    askAgain = () => (process.platform === 'darwin' && !parent ? app.focus({ steal: true }) : closing.abort())
    yes = await askQuit(names, parent, closing.signal)
    // The system or the installer can end the app while the question is open.
    if (question !== 'open') return
    again = !yes && closing.signal.aborted
  }
  question = 'no'
  if (yes) quitNow()
  else if (showsAfter) main?.show()
}

/** Shows the main window, or the question if it is open: the window would cover it. */
function show(route?: string): void {
  if (question === 'open') {
    showsAfter = true
    askAgain()
  } else if (route) main?.showScreen(route)
  else main?.show()
}

if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT)) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(QUIT)) {
      startsAgain = false
      quitNow()
      return
    }
    if (argv.includes(AT_LOGIN)) return
    // The user starts the app while it quits.
    if (quitting !== 'no') startsAgain = true
    else if (moving) focusWindow(moving)
    else show()
  })

  app.on('before-quit', (event) => {
    if (quitting !== 'no') return
    const names = question === 'not necessary' ? [] : running()
    if (!names.length) {
      quitting = 'asked'
      return
    }
    event.preventDefault()
    if (question === 'no') void askFirst(names)
    else askAgain()
  })
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-prevent-unload', () => {
      if (quitting !== 'asked') return
      quitting = 'no'
      question = 'no'
      startsAgain = false
      void dataMove?.cancel().catch((e: Error) => dialog.showErrorBox('Webstack', e.message))
    })
  })

  app.setAppUserModelId(APP_ID)
  followWindows()

  void app.whenReady().then(async () => {
    stopSpellCheckDownload()
    const atLogin = await startedAtLogin()
    const folderChoice = new DataFolderChoice({
      env: process.env,
      platform: process.platform,
      home: app.getPath('home'),
      profile: app.getPath('userData'),
      companion: companionExe(),
      app: app.isPackaged ? dirname(app.getPath('exe')) : null,
      user: userInfo().username,
    })
    let core, data, builds
    try {
      const move = await folderChoice.pendingMove()
      const end = move && (await moveData(new FolderMove(folderChoice, move, companionExe()), (window) => (moving = window)))
      if (end === 'quit') {
        if (startsAgain) startAgain()
        return quitNow()
      }
      data = await openDataFolder(folderChoice, dataFolderDialogs, loginWait(atLogin))
      if (!data) return quitNow()
      builds = new InstalledBuilds(data.builds)
      core = await openCore(data)
      await builds.scan()
    } catch (e) {
      // A data folder that is not safe, or settings that the app cannot read:
      // stop, and leave the files as they are.
      dialog.showErrorBox('Webstack cannot start', (e as Error).message)
      app.exit(1)
      return
    }
    // The renderer follows this through `prefers-color-scheme` (APP-5).
    nativeTheme.themeSource = core.settings.get().general.theme
    const log = new AppLog(data)
    log.write('info', `Webstack ${app.getVersion()} started on ${process.platform} ${process.arch}`)
    process.on('uncaughtExceptionMonitor', (e) => log.write('error', e.stack ?? e.message))
    process.on('unhandledRejection', (e) => log.write('error', e instanceof Error ? (e.stack ?? e.message) : String(e)))
    const companion = createCompanion(data.path)
    companion.on('log', (line: string) => log.write('info', `companion: ${line}`))
    const base = { ...core, companion, builds }
    const tray = new AppTray(
      () => trayView(
        core.projects.all().map(({ id, name }) => {
          const { state, problem } = runner.status(id)
          return { id, name, state, problem: state === 'degraded' || (state === 'stopped' && problem !== null) }
        }),
        router.status().state === 'failed',
        {
          // A failure is in the status of the project.
          start: (id) => void runner.start(id).catch(() => undefined),
          stop: (id) => void runner.stop(id).catch(() => undefined),
          open: (id) => void openProject(core.projects.get(id), router).catch((e: Error) => log.write('warn', `open ${id}: ${e.message}`)),
          startAll: () => void runner.startAll(),
          stopAll: () => void runner.stopAll(),
          show: () => show(),
          quit: () => app.quit(),
        },
      ),
      () => show(),
    )
    const place = await WindowPlace.open(data.windowPlace)
    const window = new MainWindow({ settings: core.settings, tray, place, quits: () => quitting !== 'no' })
    const notices = new Notices({
      wanted: (kind) => quitting === 'no' && !window.visible && core.settings.get().notifications[kind],
      show: (note) => notify(note, () => show(note.screen)),
      projectName: (id) => core.projects.all().find((p) => p.id === id)?.name ?? null,
    })
    const startButton = new StartButton((id) => runner.start(id))
    // Without it, the pages of the router have no button.
    await startButton.listen().catch((e: Error) => log.write('warn', `start button: ${e.message}`))
    const router = new Router({ ...base, startButton })
    const certs = new Certificates({ ...base, routes: router, installTool: (id) => runtimes.installTool(id), nodeCa: process.env['NODE_EXTRA_CA_CERTS'] })
    certs.on('status', (status) => {
      notices.certs(status)
      window.send('certs:status', status)
    })
    // The project server can have settings for HTTPS.
    certs.on('issued', (id) => void runner.apply(id))
    const system = new System(base)
    const services = new Services(base)
    const blockedMail = new BlockedMail(data.run, data.companion)
    await blockedMail.listen().catch((e: Error) => log.write('warn', `blocked mail: ${e.message}`))
    const runner: ProjectRunner = new ProjectRunner({ ...base, services, blockedMail, routes: router, hosts: system, trust: (php) => certs.trust(php) })
    await runner.commands.load()
    const last = await LastRunning.open(data.lastRunning)
    const before = last.list()
    last.follow(runner)
    const starts = (p: Project): boolean => (core.settings.get().general.start_projects === 'previous' ? before.includes(p.id) : p.autostart)
    const shims = new Shims({ ...base, environments: runner.environments, companion: companionExe() })
    const runtimes: RuntimeManager = new RuntimeManager({ ...base, version: app.getVersion(), runner, router, services, shims })
    const commandLine = new CommandLine({ ...base, runner, routes: router, open: (id) => openProject(core.projects.get(id), router) })
    const configs = new ConfigFiles({ ...core, runner, services })
    const windows = new EditorWindows(configs)
    editors = windows
    const computer = { platform: process.platform, env: process.env, home: app.getPath('home') }
    const apps = new ExternalApps(core.settings, computer)
    const environment = (project: Project): Promise<ProjectEnvironment> => runner.environments.project(project)
    const terminal = async (id: string, command?: string[]): Promise<null> => {
      const project = core.projects.get(id)
      return apps.openTerminal({ folder: project.root, command, ...(await environment(project)) }, join(data.projectRun(id), 'terminal'))
    }
    const gitProgram = new Git(computer)
    const git = new Repositories({ git: gitProgram, projects: core.projects, platform: process.platform, environment })
    git.on('change', (view) => window.send('git:change', view))
    git.on('clone', (run) => window.send('git:clone', run))
    void git.refresh()
    const versions = new VersionFiles({ data, projects: core.projects, platform: process.platform, detect: (project) => detectAgain(core, runtimes, project) })
    versions.on('change', (list) => window.send('versions:change', list))
    void versions.refresh()
    const hotFiles = new HotFiles({ projects: core.projects, platform: process.platform })
    hotFiles.on('change', (list) => window.send('vite-http:change', list))
    void hotFiles.refresh()
    // GIT-5, CLI-19
    const setActive = (active: boolean): void => {
      git.setActive(active)
      versions.setActive(active)
      hotFiles.setActive(active)
    }
    app.on('browser-window-focus', () => setActive(true))
    app.on('browser-window-blur', () => setActive(false))
    const commandPath = new CommandPath({ ...base, shims, app: packageProgram(app.isPackaged) })
    const checks = new Checks({ ...base, apps, git: gitProgram })
    const diagnostics = new Diagnostics({ ...core, log, router, system, certs, runtimes, commandPath, checks, builds })
    const restart = (): void => {
      startsAgain = true
      quitNow()
    }
    const firstFolder = new FirstFolder({ ...base, choice: folderChoice, runtimes, commandPath, restart })
    const mover = new DataMove({ ...base, choice: folderChoice, runtimes, checks, commandPath, restart, log: (message) => log.write('info', message) })
    dataMove = mover
    const licences = new Licences({
      builds,
      files: [...['main', 'preload', 'renderer'].map((part) => join(__dirname, '..', part, 'licences.json')), join(app.getAppPath(), 'resources/licences.json')],
      catalog: (build) => runtimes.entry(build),
    })
    registerIpcHandlers({ licences, core, firstFolder, dataMove: mover, checks, diagnostics, apps, git, versions, hotFiles, terminal, runner, router, system, runtimes, certs, configs, editors: windows, services, blockedMail, extensions: new CustomExtensions(base), commandPath }, isTrustedSender)
    runner.on('status', (status) => {
      tray.changed()
      notices.project(status)
      window.send('projects:status', status)
      windows.send('projects:status', status)
    })
    services.on('change', (view) => {
      shims.changed()
      window.send('services:change', view)
      windows.showServices(view)
      for (const id of new Set(view.instances.flatMap((i) => i.projects))) runner.serviceChanged(id)
    })
    core.projects.on('change', () => {
      tray.changed()
      window.send('projects:change', null)
    })
    router.on('status', (status) => {
      tray.changed()
      notices.router(status)
      window.send('router:status', status)
    })
    system.on('status', (status) => window.send('system:status', status))
    runner.on('status', (s) => s.problem && log.write('warn', `project ${s.id}: ${s.problem}`))
    router.on('status', (s) => s.state === 'failed' && log.write('error', `router: ${s.detail}`))
    const newVersion = new NewVersion(core.settings, notices)
    runtimes.on('change', (view) => {
      newVersion.found(view.app)
      window.send('runtimes:change', view)
    })
    runtimes.on('downloads', (list) => {
      notices.downloads(list)
      window.send('downloads:change', list)
    })
    runtimes.checkDaily()
    // The URL of a project has the port of the router, and `mail()` has the port of Mailpit.
    router.on('status', () => shims.changed())
    services.on('change', () => shims.changed())
    companion.on('ready', () => {
      // The router reads the certificates at its start, so no certificate must change then.
      void certs.check().then(() => router.start())
      void shims.start().then(() => mover.finish(companionExe())).catch((e: Error) => log.write('warn', `after the move: ${e.message}`))
      commandLine.listen().catch((e: Error) => log.write('warn', `command line: ${e.message}`))
      void system.refresh()
    })
    startCompanion()
    running = () => whatRuns(core.projects.all(), (id) => runner.status(id), services.list().instances)
    main = window
    if (!atLogin) window.show()
    void (atLogin ? tray.readySoon() : tray.ready()).then((ready) => {
      if (atLogin && !ready) window.showMinimized()
    })
    const first = core.projects.all().filter(starts).map((p) => p.id)
    last.startsWith(first)
    void runner.startAll(first)
    // The end of the session on Linux, or a command in the terminal. Windows closes the app without `before-quit`.
    // Before the event `ready`, Electron would replace these handlers.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, quitNow)
    if (process.platform === 'linux') {
      // At the end of the session, systemd ends all processes of the app at the
      // same time. Without its GPU process, Chromium then crashes with a core
      // dump. The companion stops the servers also without the app.
      app.on('child-process-gone', (_event, { reason, exitCode }) => {
        const ended = reason === 'killed' && exitCode === SIGTERM
        if (!ended && !(quitting !== 'no' && reason === 'launch-failed')) return
        log.write('info', 'The system ends the processes of the app.')
        process.kill(process.pid, 'SIGKILL')
      })
    }
    if (process.platform === 'darwin') {
      // A logout or a shutdown. An open question would stop it.
      powerMonitor.on('shutdown', () => {
        question = 'not necessary'
        setTimeout(() => quitting === 'no' && (question = 'no'), SHUTDOWN_MS)
      })
    }
    app.on('activate', () => {
      // macOS does not start a second process. This is a click in the Dock while the app quits.
      if (quitting !== 'no') startsAgain = true
      // After a restart, macOS can start the app two times: as an app that ran before, and as a login item.
      else if (window.open) return
      else if (atLogin && process.uptime() < SECOND_START_S) app.dock?.hide()
      else show()
    })
    // The user closed the last window of the editor, and the main window before it.
    app.on('window-all-closed', () => {
      if (!core.settings.get().general.close_to_tray) app.quit()
    })
    // A database needs time to stop, so the app ends after its servers.
    const quit = async (): Promise<void> => {
      // Hostnames of stopped projects can leave the hosts file (DOM-12).
      await atMost(HOSTS_MS, Promise.resolve(system.close()))
      router.close()
      git.close()
      versions.close()
      hotFiles.close()
      blockedMail.close()
      await atMost(SERVERS_MS, stopCompanion())
      await atMost(SHIMS_MS, shims.close())
      await place.close()
      await firstFolder.clean(companionExe())
      await mover.save()
    }
    app.on('will-quit', (event) => {
      if (quitting === 'ready') return
      event.preventDefault()
      if (quitting === 'waits') return
      quitting = 'waits'
      tray.close()
      void quit().catch((e: Error) => log.write('error', `quit: ${e.message}`)).finally(() => {
        quitting = 'ready'
        if (startsAgain) startAgain()
        app.quit()
      })
    })
  })
}
