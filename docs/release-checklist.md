# Release checklist

Do these manual tests before each release. CI does not cover them, because they
need admin prompts, system stores or a real desktop.

Before the manual tests, start `integration.yml` by hand on the release commit.
All jobs must be green: this run installs the builds of the published catalog and
tests the data of real databases. [ci.md](ci.md) section 4 has the steps of a
release.

Copy this list into the release issue. Mark each line per system.
`n/a` is allowed when the feature is not in the release yet.

| # | Test | macOS | Windows | Linux |
|---|---|---|---|---|
| 1 | **Install.** Download the installer from the release page of this repository. Install it. macOS: "Open Anyway" on first start. Windows: per-user, no UAC prompt. Linux: deb, rpm, pacman and AppImage each start, and the deb also starts on a system with the oldest supported glibc, for example Ubuntu 22.04. | | | |
| 2 | **First start.** The list "Set up Webstack" shows. The data folder is made (Windows: `C:\Webstack`). The VC++ runtime check works (Windows). Select a different data folder: Webstack starts again and uses it, and its files in the old folder are gone. Windows: a second user of the computer gets the offer of a different folder. | | | |
| 3 | **Helper.** Install the helper. One admin prompt only. `helper.status` says responding. Close the admin dialog one time: the app says that admin rights were not given. Remove it again. | | | |
| 4 | **Hosts.** Add a project hostname. The hosts file block is written. Remove the project: the block entry goes. | | | |
| 5 | **Ports.** Ports 80 and 443 work through the helper. A port that is in use shows its program (PRJ-35). | | | |
| 6 | **CA trust.** Make the local CA. Trust it in each store (keychain, Windows user store, system store, Chrome NSS, Firefox). A project opens on `https://` with no warning in Safari/Edge, Chrome and Firefox. Remove the trust. | | | |
| 7 | **Runtimes.** Install one PHP line and one Node line from the real catalog. A project runs. Remove them. | | | |
| 8 | **Quit.** Quit the app. No Webstack process stays (supervisor, services, Caddy). The log of each database shows a complete shutdown. Do it also with a restart of the computer while a project with databases runs. | | | |
| 9 | **Crash.** Kill the app process. All children stop, and the log of each database shows a complete shutdown. The next start cleans up leftovers. | | | |
| 10 | **Uninstall.** Remove the app. The helper, hosts entries and trust are gone or the app told the user how to remove them. Windows: do it with windows (UAC for `icacls.exe`, the CA dialog, the question about the data folder) and silent (`/S`, no dialog). One message explains the dialogs before they open. The file `ca/root-key.pem` in the data folder is gone, and a new installation makes a new CA. Do it also with a selected data folder. | | | |
| 11 | **Custom PHP extension** (PHP-12). Add a file that the browser downloaded. The page of the project uses it. Remove it. Mac with Apple silicon: also a file without a signature, which the app must refuse with a message. Windows: `imagick` with its DLL files. | | | |
| 12 | **Tray.** The icon shows the state, and the menu starts, opens and stops a project. Close the window: the project continues, and the icon stays. macOS: the Dock icon hides, and a new start of the app opens the window. Linux: do it on a desktop with a tray and on GNOME without the extension, where the note shows one time. | | | |
| 13 | **Quit question.** With a project that runs, quit asks first. A sign-out and a shutdown do not wait for the question. | | | |
| 14 | **Start at login.** Turn it on, then restart the computer. The app starts one time, with no window. Turn it off in the settings of the system: the app shows this. Windows: after an uninstallation, the `Run` key has no value of the app. | | | |
| 15 | **Notifications.** Close the window. The first time, a notification tells where the icon is (macOS asks for the permission). Stop the PHP process of a project with a program of the system: a notification shows, and a click opens the project. An installed app only, because Windows needs the Start menu entry. | | | |
| 16 | **Checks and diagnostics.** The System screen names Git, the editor and the terminal. Start the nginx program of a build in a terminal: the screen shows it as a leftover server and stops it. "Export diagnostics" shows no user name, home folder, computer name, password or value of a variable, and the system opens the saved archive. | | | |
| 17 | **Recovery.** Use the port of a service with a different program, then start a project that needs the service: the message names the program. End that program: the service starts, and the project runs. End the PHP process of a project again and again: the message says that PHP does not start again by itself, and "Start again" on the Overview tab corrects it. Restart the computer while a project runs: `app.log` has no error or warning for the end of the session. | | | |
| 18 | **Config of a service.** "Edit config" opens the editor of the app. Save a change: the editor offers the restart, and the service uses the change after it. Save a setting that is not valid and restart: the editor shows why the service does not start. | | | |
| 19 | **Smart App Control**. With the setting on, note what Windows blocks and which messages show. The text in [windows-install.md](windows-install.md) agrees with it. Do it on a computer that can go back to a snapshot. | n/a | | n/a |
| 20 | **Network folders**. A new project in `\\server\share`, in a folder of WSL and on a drive letter for a network folder is refused, with the reason. | n/a | | n/a |
| 21 | **Window.** Change the size and the position, then quit and start the app: the window is the same. Do it also with a maximized window, and with a second screen that has a different scale. Disconnect that screen: the window opens on the other one. Linux: X11 and Wayland (no position on Wayland). Start at login: the window opens later with the same size. | | | |
| 22 | **New version**. Start the version before this one with the catalog of the new release: a strip and one notification show. A click on the notification opens the app, and "Download" opens the release page. Start without a network: no error. | | | |
| 23 | **Licence, privacy and licences of others**. "About" shows the MIT licence and the text of `privacy.md`. "About" lists the installed programs and the libraries. "Show" opens the licence folder or the page, and "Electron and Chromium" opens its window. | | | |
| 24 | **Duplicate settings**. Duplicate a project with a database and a changed web server config. Both projects run at the same time, each with its own address and its own database. | | | |
| 25 | **Move of the data folder**. With a project, its databases and the commands in terminals, move the folder to a different disk in Settings, Disk space. The window shows the progress. The project runs after it with the same data, a new terminal finds `php`, and the files of Webstack in the old folder are gone. Move it back. Do it again and end the app during the copy: the next start does the move. Do it again and select "Cancel": Webstack uses the old folder, and the new one is gone. | | | |
| 26 | **Update of the app**. Install the version before this one. Make a project with a MySQL and a PostgreSQL database, a changed setting and a changed web server config, and write rows to the databases. Install the new version while the project runs. The new version opens with the same projects, settings and rows, the project starts, and the helper and the commands in terminals work. `n/a` for the first release. | | | |
| 27 | **Files of databases** (SVC-30, SVC-33). Export a database to a `.sql.gz` file, import it into a different database, and move a database to a different version. The rows are correct in the database program that "Open in database program" starts. An import of a damaged file shows the reason. | | | |
| 28 | **Mail** (SVC-41). PHP `mail()` of a project with Mailpit shows in the Mailpit page. Without Mailpit, the message offers it, and no mail leaves the computer. | | | |
| 29 | **Tools of a project.** Make a new Vite project and open it on `https://` in a browser: a change of a file shows without a reload of the page. In a project with a `composer.json` from a real framework, `composer install` ends without an error, and its page opens. | | | |
| 30 | **Commands in a terminal** (CLI-10 to CLI-18). In a new terminal and in the terminal of VS Code, `php`, `node` and `composer` in the project folder use the versions of the project. `webstack start` and `webstack stop` work. Quit the app: `php`, `node` and `composer` still work. | | | |
| 31 | **Git** (GIT-2 to GIT-6). Make a project from a private repository, with the Git login of the system. Pull and push from the project screen. With no network, the screen shows the message of Git. | | | |
| 32 | **Sleep and idle use** (NFR-1). Put the computer to sleep with a project and its databases running, and wake it: the page opens without a restart. With no project running, the app and its processes use no measurable CPU for five minutes. | | | |

Automatic tests that run in CI (for reference):

- `ci.yml`, every pull request, Linux: lint, type check, Vitest, `cargo fmt`,
  `clippy`, `cargo test`, RPC type check.
- `integration.yml`, pull requests with the label `ready` and weekly: `cargo test`,
  build, Playwright smoke test of the dev build and of the packaged app,
  installers, on Linux, Windows and macOS. The tests with the published catalog
  and real databases run only by the rules in [ci.md](ci.md) section 1.
- `earlier-versions.test.ts`, a part of Vitest: opens the settings files that
  each released version made.

After the release, save the settings files of the released version for that test
([ci.md](ci.md) section 5).
