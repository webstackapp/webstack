// The text of the tray, and of the dialogs that the core shows without a window (APP-6).
import type { ProjectState } from '@shared/status'

const MAX_NAMES = 5

export const text = {
  /** Names in one line. */
  list: (names: string[]) => (names.length > MAX_NAMES ? `${names.slice(0, MAX_NAMES - 1).join(', ')} and ${names.length - MAX_NAMES + 1} more` : names.join(', ')),
  tray: {
    /** For example "Webstack: 3 running, 1 with a problem". */
    summary: (running: number, problems: number) =>
      `Webstack: ${[running || !problems ? `${running || 'none'} running` : '', problems ? `${problems} with a problem` : ''].filter(Boolean).join(', ')}`,
    /** Before the name of a project. A menu of the system has no own icons on each desktop. */
    marks: { ok: '●', problem: '⚠', off: '○' },
    busy: { starting: 'Starting', stopping: 'Stopping' } satisfies Partial<Record<ProjectState, string>>,
    start: 'Start',
    stop: 'Stop',
    open: 'Open in browser',
    startAll: 'Start all',
    stopAll: 'Stop all',
    show: 'Open Webstack',
    quit: 'Quit Webstack',
  },
  quit: {
    title: 'Quit Webstack?',
    detail: (names: string[]) => `This will stop:\n${names.join('\n')}`,
    more: (n: number) => `and ${n} more`,
    task: (project: string, command: string) => `${project}: ${command}`,
    quit: 'Quit',
    cancel: 'Cancel',
  },
  dataFolder: {
    title: 'Webstack cannot use its data folder',
    detail: 'Webstack keeps its settings, downloads, logs, certificates and databases in this folder.',
    usual: (path: string) => `The usual folder is ${path}. It possibly has different projects.`,
    use: (path: string) => `Use ${path}`,
    useUsual: 'Use the usual folder',
    select: 'Select a folder…',
    retry: 'Try again',
    quit: 'Quit',
    dialog: 'Select the data folder of Webstack',
  },
  notices: {
    project: { one: (name: string) => `${name} has a problem`, more: (n: number) => `${n} projects have a problem` },
    certificate: {
      one: (name: string) => `${name}: the certificate cannot be renewed`,
      more: (n: number) => `The certificates of ${n} projects cannot be renewed`,
    },
    router: 'No project opens in the browser',
    routerFailed: 'The front router does not run.',
    downloadDone: (n: number) => (n === 1 ? 'Download complete' : `${n} downloads complete`),
    downloadFailed: (n: number) => (n === 1 ? 'Download failed' : `${n} downloads failed`),
    update: (version: string) => `Webstack ${version} is available`,
    updateBody: 'Select this message to see the download.',
    closed: {
      title: 'Webstack continues to run',
      body: process.platform === 'darwin' ? 'Its icon is in the menu bar. To stop Webstack, select "Quit Webstack" there.' : 'Its icon is in the tray. To stop Webstack, select "Quit Webstack" there.',
    },
  },
  noTray: {
    title: 'Webstack continues to run',
    detail:
      'This desktop has no place for the icon of Webstack. When you close the window, Webstack minimizes it, and your projects continue to run.\n\n' +
      'To get the icon on GNOME:\n' +
      '1. Install the package "gnome-shell-extension-appindicator" of your distribution.\n' +
      '2. Turn on the extension in the app "Extensions". If your system does not have this app, install the package "gnome-extensions-app" (Fedora) or "gnome-shell-extension-prefs" (Debian, Ubuntu).\n' +
      '3. Log out, and log in again.\n\n' +
      'This message shows only one time.',
    ok: 'OK',
  },
}
