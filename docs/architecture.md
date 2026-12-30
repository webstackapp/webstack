# Architecture

This document tells how Webstack is built, and why. The
[functional specification](functional-spec.md) tells what it does. IDs such as
`PRJ-31` and `NFR-3` refer to it. The catalog format is in
[catalog.md](catalog.md).

## Why it is built this way

- **Native programs, no Docker.** Native programs are fast, use little memory
  and need no Docker Desktop. The cost: the project must find or repackage
  programs that work from any folder, for three operating systems.
- **Downloads on demand.** The installer has only the app and the companion.
  PHP, Node, web servers and services come from a signed catalog when a project
  needs them. So a new PHP version needs no new version of the app, and the
  installer stays small. The first use of a version needs a network connection.
- **Electron.** The same Chromium on all systems, one language for the window
  and the core, and good support for the tray and for packages. The installer is
  small next to the programs that the app manages. Tauri and Wails use the web
  view of the system, which is different on each system.
- **One companion program in Rust.** Node.js has no functions to stop a complete
  process tree without orphans, and a shim must start in some milliseconds. One
  program with several roles is the only native part.
- **A front router, and one web server for each project.** One Caddy has ports
  80 and 443 and the certificates. Behind it, each project has its own nginx or
  Apache. So projects can use different servers, and an error in a config that
  the user edited stops only that project. The cost is one more local step for
  each request.
- **Hosts file.** It is simple and works the same way on the three systems. The
  limit: no wildcard names.
- **Own certificate authority.** The app makes the certificates with a library
  (rcgen). Only the steps for the trust stores are project code. They use the
  method of mkcert, and add cases that mkcert does not have, such as Firefox on
  Windows.
- **Loopback only.** Nothing is open to the network. On macOS, a normal user can
  bind ports 80 and 443 only on all interfaces, so the helper binds them.
- **No files in the project folder.** The settings are in the data folder of the
  app, so a repository stays clean. The limit: a team cannot share the settings
  in a repository.
- **Shared services.** Projects that use the same database version share one
  server, to use less memory. A project can also have its own server.
- **External tools.** The app has no code editor, terminal, Git client or
  database browser. It opens the ones that the user has. It edits only its own
  config files, because it can check them and show the error at the correct
  line.
- **JSON files, no database.** The settings are small. One file for each project
  is easy to read, to back up and to repair. Only the core writes them.
- **Minimum systems.** The Linux builds of PHP need glibc 2.35. Homebrew makes
  packages only for the three newest versions of macOS.

## 1. Parts

| Part | Language | Runs as | Job |
|---|---|---|---|
| Core | TypeScript | Electron main process | Project model, storage, config generation, catalog logic, start/stop order, IPC to the UI, socket for the `webstack` command |
| UI | Vue 3 + TypeScript (Vite, Nuxt UI, Tailwind, Pinia, Vue Router) | Electron renderer, no Node, context isolation on (NFR-6) | The window of the app |
| Companion, supervisor role | Rust | One long-lived child of the core, stdio link | Downloads, unpack, CA and certificates, start and stop of every runtime process, hosts file (Windows), trust steps without root |
| Companion, guard role | Rust (same binary) | One small process per child, macOS only | Stops its child when the supervisor is gone |
| Companion, helper role | Rust (same binary, root-owned copy) | launchd daemon (macOS), systemd service (Linux) | Hosts block, bind 80/443 on loopback and pass the sockets, Linux system CA store and Firefox policy |
| Companion, shim and CLI role | Rust (same binary) | Started by the user's shell | `php`, `node`, ... shims and the `webstack` command |
| Caddy | Go (vendor build) | Child of the supervisor | Front router on 80/443 |
| nginx or Apache | vendor or repackaged | Child, one per running project | Project server |
| PHP-FPM / `php-cgi` | repackaged / official | Child, one master per running project (macOS, Linux) or N workers (Windows) | PHP workers |
| Services | vendor or repackaged | Child, one per instance | MySQL, MariaDB, PostgreSQL, Valkey/Redis, Mailpit |

One companion binary has all roles. The role comes from the first argument or,
for shims, from the program name.

```
renderer (Vue) ──typed IPC──> core (Electron main) <── local socket ── `webstack` CLI
                                 │
                       stdio JSON-RPC
                                 │
                       companion supervisor ── Unix socket ──> companion helper (root)
                                 │                                        (macOS, Linux)
              ┌──────────────────┼───────────────────┬────────────────┐
           [guard]            [guard]             [guard]          [guard]     (macOS only)
              │                  │                   │                │
            Caddy        nginx / Apache        PHP-FPM / php-cgi   services, processes
```

## 2. Division of work between core and companion

- The core owns the project model and all decisions. It generates every config
  file (Caddyfile, nginx or Apache config, `php.ini`, FPM config, service
  config) in TypeScript, and writes it to the data folder.
- The companion owns operating system work: HTTP downloads, hash and signature
  checks, unpack, certificates, process start and stop, port checks, trust
  stores, hosts file, helper calls.
- The companion has no project model. A process start gets a full
  description: program, arguments, working folder, environment, stop method,
  restart policy, readiness check, log file (section 4.4).
- The companion applies the restart policy itself, so a crash loop does not
  need the core. It reports each state change as an event.
- Reason: config generation needs the project model and is easy to unit test in
  TypeScript. OS work needs native APIs (Job Objects, `prctl`, SCM rights) and
  must not block the Electron main thread.

## 3. Data folder

### 3.1 Location

| Platform | Default path |
|---|---|
| macOS | `~/Library/Application Support/Webstack` |
| Linux | `$XDG_DATA_HOME/webstack` (normally `~/.local/share/webstack`) |
| Windows | `C:\Webstack`, shown at the first start |

The usual path has no spaces on Linux and Windows. On macOS it has one space,
and a selected path can have more; every generated config quotes paths.

The user can select a different folder:

- `data-folder.json` has the path: `{ "schema": 1, "path": "D:\\Webstack" }`. It
  is in `%APPDATA%\Webstack` (Windows), `~/Library/Application Support/Webstack`
  (macOS) or `$XDG_CONFIG_HOME/Webstack` (Linux, normally `~/.config/Webstack`).
  Without the file, the app uses the default path. The app and the companion
  read it; only the app writes it.
- `WEBSTACK_DATA` has priority. The choice is then not possible.
- The first-start screen can change the folder while `setup_done` is false, no
  download runs, and there are no projects, builds, instances, databases and
  global npm packages. The core tests the new folder, writes `settings.json`
  there, writes `data-folder.json`, and quits. After all servers have stopped,
  it deletes its files in the old folder (`webstack delete-data`) and starts
  again.
- An empty folder, or one with a `settings.json` of Webstack, is used as it is.
  If it has other files, or is the root of a disk, the app uses the folder
  `Webstack` in it (`webstack` on Linux).
- Refused: a path with control characters or one of `" { } : ;`, a path of more
  than 100 bytes, a folder in the current data folder, a folder of a different
  user. macOS and Linux: a disk that does not keep access rights or links (FAT,
  exFAT), or that starts no programs. Windows: a path that is not ASCII, a
  network folder, a drive without access lists (FAT, exFAT), a folder in the
  installed app.
- If the core cannot use the folder at the start, a dialog of the system shows
  the reason, with "Try again" and "Select a folder". On Windows it also offers
  a free folder, `C:\Webstack-<user>` or `C:\Webstack-2`, if the default one
  belongs to a different user. If the selected folder does not have
  `settings.json`, for example because its disk is not connected, the core makes
  no new one. After a start at login, it first waits 30 s for the disk.

The user can move the folder later. The rules for the new folder are the same,
and it must not have data of Webstack:

1. The core refuses the move if `WEBSTACK_DATA` is set, a download runs, a
   server of an earlier run did not stop (LOG-6), or the disk does not have
   space for the data and 500 MB more. It does not need the space if both
   folders are on the same disk and this disk can clone files.
2. It makes the new folder with the file `.webstack-move`, removes the commands
   from the `PATH`, and quits. After all servers have stopped, it adds the move
   to `data-folder.json`: `"move": { "to": "E:\\Webstack", "commands": true }`.
   `path` is still the old folder. `commands` tells if the commands were on the
   `PATH`.
3. At the next start, before the core opens the data folder, it runs
   `webstack move-data <from> <to>` and shows a window with the progress. This
   command:
   - refuses a new folder without `.webstack-move`, because its disk is possibly
     not connected. It locks this file, so only one copy runs;
   - stops the servers that the last run left (4.1), and deletes the part of an
     earlier copy;
   - copies the entries of 3.2, with access rights, times and links. It does not
     copy `downloads/`, `shims/`, `shim-index.json`, sockets, PID files,
     temporary folders, and folders in `projects/`. The app makes the first
     three again;
   - replaces the old path in the text files of `config/` and in the `.conf` and
     `.cnf` files of a database, where the name of an entry of 3.2 follows the
     path. It does not change the path of a project of the user in the old
     folder;
   - corrects the builds that have their path in their files (5.3);
   - compares the size of each file, and writes the data of the user to the
     disk. `settings.json` is the last file;
   - writes the progress to stdout as JSON lines. When its stdin closes, it
     stops and deletes the copy. So it also stops after a crash of the app.
4. The core writes the new path to `data-folder.json`, with
   `"rest": { "folder": "<old folder>", "commands": true }`, deletes
   `.webstack-move`, and starts with the new folder.
5. When the companion runs, the core puts the commands on the `PATH` again, then
   deletes its files in the old folder with `webstack delete-data`, and removes
   `rest`. If this fails, for example because a program uses a file, it does it
   again at the next start.

If the app stops before step 4, the old folder is complete, and the next start
does step 3 again from the beginning. If it stops after step 4, the new folder
is complete. "Cancel" deletes the copy and the entry `move`.

Access rights:

- macOS, Linux: mode 0700. The app does not use a folder of a different user.
- Windows: the folder has its own access list with full access for the user, the
  administrators and the system. It inherits nothing from `C:\`, and all files
  in it inherit this list. At each start, before the core writes a file, it runs
  `webstack data-folder <dir>`:
  - No folder: make it with this list. The user is the owner.
  - A network folder, or a drive without access lists: stop.
  - The folder, or a link in its place, belongs to a different user: stop. The
    app shows the reason and asks for a different folder.
  - The folder has a different list, for example from an earlier version: set
    the list, then look at the owner of each file. If a different user made
    one, stop and show its path. The next start does the check again.
- The default path is the same for all users of a Windows computer, so a second
  user needs a different folder.

### 3.2 Layout

```
<data>/
  settings.json               app settings (3.3)
  projects/<id>.json          one file per project (3.3)
  shim-index.json             read by shims and `webstack list|which` (3.4)
  instances/<id>.json         one file per service instance
  catalog/                    cached catalog + .minisig2, revoked key IDs (catalog.md 1)
  builds/<pkg>/<ver>-<rev>/   unpacked builds; build.json written last (5.4)
  downloads/                  partial and cached downloads
  ca/                         root.pem, root-key.pem (0600), php-ca.pem (section 10)
  certs/<project-id>/         cert.pem, key.pem (0600)
  config/caddy/               Caddyfile, Caddy XDG dirs and storage
  config/default/             config of the default versions, for the shims (7)
  config/projects/<id>/       generated server config, php.ini, php-cli.ini, fpm.conf
  config/projects/<id>/bin/   the commands of the tools (5.5)
  config/projects/<id>/extensions/<ext>/  custom PHP extension and its DLL files (PHP-12)
  config/projects/<id>/user/  user snippets, manual-mode file, `php/*.ini` (PHP-5)
  config/projects/<id>/valid/ last valid content of the user files (EDT-5)
  config/instances/<id>/      generated and user override config
  data/<instance-id>/         service data folders
  run/                        sockets, pid files, supervisor state (4.5)
  logs/                       app, router, per project, per instance (rotated)
  shims/                      copy of the companion and shim links (7)
  npm/                        packages of `npm install -g` (7)
  backups/                    settings backups at migration (DATA-2)
```

- `run/` holds `caddy-admin.sock` (macOS, Linux), `core.sock` (macOS, Linux),
  FPM sockets `fpm-<project-id>.sock`, `supervisor.json`, and `hosts.json` (the
  hostnames that the app wrote last, DOM-14), and `last-running.json` (the
  projects that ran before the last quit), and `window.json` (the place of the
  main window).
- Unix socket paths must be shorter than 104 bytes (macOS). If `<data>/run`
  is too long, the socket goes to `webstack-<uid>/` with mode 0700, in
  `$XDG_RUNTIME_DIR` or the temporary folder.

- `config/projects/<id>/user/<nginx|apache>/` holds `top.conf` and
  `server.conf` (WEB-31), and `manual.conf` in manual mode (WEB-32). An
  earlier manual file gets the name `manual.<time>.conf`. The user's
  `php.ini` is `user/php/php.ini`. The core creates a missing file and never
  changes one. While a project is up, the core watches these folders and
  applies a change (WEB-34).
- `managed.conf` (Apache), and `managed-http.conf` and `managed-server.conf`
  (nginx), hold the values that the app controls: internal address, PHP
  address and public ports (WEB-33). A manual file must include them.

### 3.3 Settings and project files

- JSON, UTF-8, one `schema` integer per file. The core migrates a file forward
  when it reads an older schema, and first copies the old file to `backups/`
  (DATA-2).
- Only the core writes. Write method: write `<name>.tmp`, flush, rename over
  the old file (atomic on all three systems; on Windows `MoveFileEx` with
  `MOVEFILE_REPLACE_EXISTING`).
- Secrets (database passwords, secret environment values) are stored in the
  project file in plain text, readable only by the user (0600; Windows: the
  data folder ACL of the user).

`projects/<id>.json` (shortened):

```json
{
  "schema": 1,
  "id": "shop",
  "name": "Shop",
  "root": "/Users/dev/Sites/shop",
  "mode": "php",
  "php": { "line": "8.3", "build": null, "extensions": { "xdebug": false, "intl": true },
           "settings": { "memory_limit": "512M" }, "workers": 5, "custom_extensions": [] },
  "node": { "line": "22", "pm": "pnpm", "pm_line": null },
  "server": { "type": "nginx", "manual": false, "port": 20412 },
  "hostnames": ["shop.test", "admin.shop.test"],
  "https": "redirect",
  "hosts_mode": "keep",
  "services": [ { "instance": "mysql-8.4-shared",
                  "account": { "databases": ["shop"], "user": "shop", "password": "..." } } ],
  "commands": [ { "id": "vite", "name": "Vite", "kind": "process", "cmd": "pnpm run dev", "cwd": "", "env": [],
                  "autostart": true, "restart": { "policy": "on-failure", "max_retries": 5 }, "stop_timeout_s": 10,
                  "serves_http": { "port": 20413, "fixed": false, "timeout_s": 60, "hostname": null } } ],
  "proxy_command": "vite",
  "env": [ { "name": "APP_ENV", "value": "local", "secret": false } ],
  "autostart": false
}
```

An instance of a service has a file `instances/<id>.json`. The ID is
`<service>-<line>-shared` or `<service>-<line>-<project>`; Redis has no line
in its ID, and Mailpit has one instance, `mailpit`.

```json
{
  "schema": 1,
  "id": "mysql-8.4-shared",
  "service": "mysql",
  "line": "8.4",
  "project": null,
  "port": 3306,
  "web_port": null,
  "pinned": false,
  "admin_password": "...",
  "kept": [ { "databases": ["old-shop"], "user": "old_shop", "password": "..." } ]
}
```

`kept` has the accounts and databases that stay when a project leaves the
instance (PRJ-52). Project files and instance files have passwords, so only the
user can read them (mode 0600 on macOS and Linux).

### 3.4 `shim-index.json`

The core writes it after each change that a shim can see. The shim reads only
this file. The types are in `companion/rpc` (`ShimIndex`).

```json
{
  "schema": 1,
  "default": { "path": [], "env": {}, "defaults": {}, "programs": {} },
  "projects": [
    { "id": "shop", "name": "Shop", "root": "/Users/dev/Sites/shop", "url": "https://shop.test/",
      "scope": {
        "path": ["…/config/projects/shop/bin", "…/builds/php/8.3.37-2/bin"],
        "env": { "PHPRC": "…/config/projects/shop", "WEBSTACK_PROJECT_ID": "shop" },
        "defaults": { "APP_ENV": "local", "NODE_EXTRA_CA_CERTS": "…/ca/root.pem" },
        "programs": {
          "php": { "title": "PHP 8.3.37", "argv": ["…/builds/php/8.3.37-2/bin/php"],
                   "env": {}, "optional": false, "default": false } } } }
  ]
}
```

- A scope is the environment of a project (4.7), or that of the default
  versions. The core decides everything that needs more than the current folder
  and `PATH`, so the shim stays small and fast.
- `env` is always set. `defaults` is set only if the terminal does not have the
  variable.
- `programs` has the commands of the groups that are on (`shims` in
  `settings.json`). An empty `argv` means that the program is not installed.
  With `optional`, the next program on `PATH` can do the work. `default` means
  that the program is not from the project. `env` has variables for this program
  only, for example the address of a database. The shim sets them only if the
  terminal and `defaults` do not have them.
- `root` is the real path, without links.
- Secret environment values are in this file too, because shims must apply
  them (PROC-14). The file is 0600.
- The file stays when the app closes. The core writes it again when the
  companion is ready, because the variables have the path of the local CA.

### 3.5 Detection of a project folder (section 5.3 of the functional spec)

- `projects:detect` reads files in the root of the folder. It runs no program
  and changes nothing. It reads only normal files up to 1 MB. A file that is
  not valid gives a note for the user and does not stop the detection.
- The most exact file wins. PHP: `.php-version`, `.tool-versions`,
  `config.platform.php`, `require.php`. Node: `.nvmrc`, `.node-version`,
  `.tool-versions`, `volta.node`, `engines.node`. The result is the default line
  for new projects if it has a version in the range, otherwise the newest line
  that has one. The line must have a build for the system.
- The command of a preset is `<pm> run dev`, or `start` if there is no `dev`.
  The core adds arguments (`{port}`, `{hostname}`) only if the script is one
  plain call of `next dev`, `nuxt dev`, `vite` or `vp dev` (Vite+). For all
  other scripts, the process gets only the variables of 4.7. A command such as
  `pnpm run dev` that the user writes gets the same arguments when it starts.
- If a PHP project has Vite, its process and its install command become a part
  of the project. The process gets its own hostname (section 11).
- The public folder is `public` for Laravel and Symfony, and for a different PHP
  project that has `public/index.php` and no `index.php`.
- The install commands become tasks of the project. The app starts them only if
  the user agrees (PRJ-16).
- `projects:differences` compares the project with the folder. Each difference
  has the change that the app makes if the user accepts it (PRJ-24).

## 4. Supervisor

### 4.1 Common model

- The core starts one supervisor at app start: `companion supervise --data
  <data>`. stdin/stdout carry JSON-RPC (section 6). stderr carries the companion
  log; the core writes it to `logs/companion.log`.
- When stdin closes (core quit or crash), the supervisor stops all children with
  the graceful method, then kills what is left after 15 s, then exits.
- When the app quits, its windows close at once, but its process waits for the
  end of the supervisor, at most 20 s.
- The supervisor also stops all children when the session of the user ends: on
  macOS and Linux at SIGTERM, SIGINT or SIGHUP, on Windows see 4.4.
- Each child has a **group**: `router`, `project:<id>`, `instance:<id>`. The
  core can stop a whole group.
- Before it starts anything, the supervisor waits for the supervisor of the last
  run, if that one still stops its children. Then it reads `run/supervisor.json`
  from the last run and stops leftovers (PROC-8, NFR-4). A leftover counts only
  when its pid, start time and executable path (inside `<data>/builds/`) all
  match.

### 4.2 macOS: guard per child

- The supervisor starts `companion guard --fd <n> -- <program> <args>` for
  each child. The guard starts the child, then waits for the child to exit or
  for its parent to go (`kqueue` `EVFILT_PROC` `NOTE_EXIT` on the supervisor
  pid; `getppid()` check as fallback).
- When the supervisor is gone, the guard sends the stop signal to its child by
  pid (PHP-FPM has its own process group), waits 15 s, then sends SIGKILL.
- Leftover search after a crash uses the guard command line, which contains
  the data folder path.
- Process trees of user commands (PROC-7): the guard puts the child in a new
  process group (`setpgid`) and signals the group. Exception: PHP-FPM, which
  makes its own group; the guard signals its pid.

### 4.3 Linux: process group and parent-death signal

- One long-lived spawner thread starts every child, because
  `PR_SET_PDEATHSIG` fires when the parent **thread** exits.
- Between fork and exec: `setpgid(0, 0)`, `prctl(PR_SET_PDEATHSIG, SIGTERM)`,
  and a check that the parent pid did not change.
- The supervisor is a child subreaper (`PR_SET_CHILD_SUBREAPER`), so
  grandchildren come back to it and are reaped.
- Stop: the stop method, then SIGKILL to the process group after 15 s.
- Servers have no guard process. A command of the user (4.7) has one, the same
  as on macOS: the parent-death signal reaches only the shell, not the programs
  that it started. 

### 4.4 Windows: Job Objects

- The supervisor makes one job for itself. For each child it makes a nested
  job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
- It starts the child with `PROC_THREAD_ATTRIBUTE_JOB_LIST` (or
  `CREATE_SUSPENDED`, assign, resume), so no grandchild escapes the job.
- When the supervisor dies, Windows closes its job handles and kills every
  child. No guard process.
- Stop: the stop method, then `TerminateJobObject` after 15 s. A child can have
  a direct stop method (`DirectStop`), which starts no program.
- End of the session: the supervisor has a hidden window and the shutdown level
  0x3FF, so Windows asks it before the servers and the app. At `WM_ENDSESSION`,
  it stops the children that have a direct stop method, ends all others at once,
  and answers when all have stopped, at most after 4.5 s. It does not exit then,
  because the core would start it again. If the session does not end, it exits
  after 15 s.
- The core starts the supervisor detached. If not, it is in the job of Node.js,
  and Windows kills it when the core ends.
- Console: children start with `CREATE_NO_WINDOW`. Graceful stop never uses
  `GenerateConsoleCtrlEvent`; each service has a stop command.

### 4.5 Process description

`proc.start` takes this object. The core builds it from the catalog `layout`
and the project.

```json
{
  "id": "project:shop/php",
  "group": "project:shop",
  "argv": ["builds/php/8.3.37-2/sbin/php-fpm", "-F", "-y", "config/projects/shop/fpm.conf",
           "-c", "config/projects/shop/php.ini"],
  "cwd": "config/projects/shop",
  "env": { "TZ": "Europe/Rome" },
  "env_clear": true,
  "log": { "file": "logs/projects/shop/php-fpm.log", "max_bytes": 10485760, "keep": 3 },
  "stop": { "method": "signal", "signal": "TERM", "timeout_ms": 15000 },
  "restart": { "policy": "on-failure", "max_retries": 5, "backoff_ms": [500, 1000, 2000, 5000, 10000] },
  "ready": { "unix": "run/fpm-shop.sock", "timeout_ms": 10000 }
}
```

| Field | Values |
|---|---|
| `shell` | In place of `argv`: a command line of the user, for the shell of the system (4.7) |
| `open_stdin` | stdin stays open, with no input. Without it, stdin is empty |
| `limited` | On Windows, the child has no administrator rights, also if the supervisor has them. Not with `shell` |
| `reload` | How `proc.reload` works: `method` `signal`, `command` or `event`, as in `stop`. The signal goes only to the child, not to its group |
| `stop.method` | `signal` (macOS, Linux), `command` (`argv` of a stop program), `event` (Windows named event, Apache `ap<pid>_shutdown`), `terminate` |
| `restart.policy` | `never`, `on-failure`, `always` (PROC-3). The web server and PHP of a project use `always` |
| `ready` | `tcp` (`host:port`, with `greeting`, the server must also send data first), `unix` (path), `http` (URL, 2xx–4xx counts as ready), or none. After `timeout_ms` the state is `running` with a `detail`; the check continues, and the state becomes `ready` when it passes |
| `log` | The companion writes stdout and stderr to one rotated file. With `stderr_file`, stderr goes to a second file |

`supervisor.json` (rewritten after each start and exit):

```json
{ "schema": 1, "companion_pid": 4121, "started": "2026-12-13T09:00:00Z",
  "children": [ { "id": "router/caddy", "pid": 4130, "start_time": 1765616401,
                  "exe": "builds/caddy/2.11.9-1/caddy", "guard_pid": 4129, "job_pids": [] } ] }
```

### 4.6 Logs and output

- The companion writes each child's output to its log file and rotates it
  (LOG-4). The core reads log files for the log viewer.
- `logs.max_mb` in `settings.json` is the largest size of one file. The core
  puts it in the `log` of each `proc.start`.
- Exceptions: `app.log` has a fixed limit of 5 MB. On Windows, nginx and Apache
  write their own logs, which rotate only at the start of the project.
- Live output goes over stdio only for subscribed ids (`proc.subscribe`), so
  idle output does not load the main process. The UI subscribes when a log
  view or task view is open.
- Output is passed as raw bytes in base64 chunks, with colour codes kept
  (PROC-6). The UI renders ANSI.

### 4.7 Processes and tasks of the user (section 11 of the functional spec)

- A command runs in the shell of the system: `/bin/sh -c "<cmd>"`, and `cmd.exe
  /d /s /c "<cmd>"` on Windows. The ID in the companion is
  `project:<id>/command:<command id>`.
- The end of a command is the end of all its programs. When the shell ends, the
  guard gives the rest of the process group the time of `stop.timeout_ms`, then
  sends SIGKILL. On Windows, the job ends all of them at once.
- Environment, later entries win: `FORCE_COLOR` and `CLICOLOR_FORCE`, the base
  environment with `NODE_EXTRA_CA_CERTS` and, on macOS, `PGGSSENCMODE=disable`
  and an empty `MIBS`, the proxy variables of the system, `PHPRC` (the folder
  with `php-cli.ini`) and `PHP_INI_SCAN_DIR`, the variables of the project,
  those of the command, then `WEBSTACK_PROJECT_ID`, `WEBSTACK_HOSTNAME` and
  `WEBSTACK_URL`. `PATH` starts with the folders of 5.5.
- A process has an open stdin, because some programs that watch files (esbuild,
  Tailwind CSS) end when stdin closes. A task has an empty stdin, so that it
  does not wait for input.
- The log file is `logs/projects/<id>/command-<command id>.log`. The start of a
  task rotates it, so the file has only the last run.
  `run/projects/<id>/commands.json` has the time and the exit code of the last
  run of each command (PROC-13).
- A stop of the project stops its processes, but not its tasks. A process that
  is `failed`, or that waits for a restart, makes the project degraded. A
  process that ended with exit code 0 does not, and a task never does.
- After a change of the settings, the core restarts only the processes whose
  description changed.

**Processes that serve HTTP** (PROC-10, PROC-11):

- `serves_http.port` is from the range of 8.3, or the user fixed it (`fixed`).
  The process gets it as `PORT`, and in place of `{port}` in the command line.
- The ready check is a connection to `localhost:<port>`, because many servers
  listen only on `::1`. Then the core finds out which address answers and puts
  it first in the server config. On Windows, a connection to an address where
  nothing listens can take two seconds.
- `proxy_command` is the process that answers in Proxy mode. The start of the
  project waits for it, and the hostname shows the "starts" page. A stop or a
  change of the project ends the wait. The process always starts with the
  project. If it does not run or does not listen, the project is degraded.
- Development servers refuse requests for hostnames that they do not know. For
  Vite, the core sets `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` to the primary
  hostname and its subdomains, and for Nuxt it sets `NUXT_HOST`. Next.js has no
  variable for this, so its command needs `-H {hostname}`.

## 5. Download and unpack

### 5.1 Catalog

1. The core asks `catalog.refresh`. The companion fetches
   `catalog-<platform>.json` and `.minisig2` over HTTPS from the built-in URL.
2. The companion checks the SLH-DSA signature against the two built-in public
   keys and the stored revoked key IDs, then `schema`, `platform`, `sequence`
   and `expires` (catalog.md 2).
3. If all checks pass, it writes both files to `catalog/` and returns the JSON.
   Otherwise it returns the cached catalog and the reason (UPD-3).
4. `catalog/state.json` keeps the highest `sequence`, the time of the last
   valid catalog and the revoked key IDs. So a damaged cache does not let an
   old catalog in.
5. At start, the core first asks for the cached catalog only (`cached: true`),
   then for the current one. It checks again each day while the app runs.

### 5.2 Download

1. The core picks the build and its `requires` (catalog.md 4). It checks
   `sysdeps` first (Windows VC++ minimum). If one is missing or too old, the
   user must agree to install it. It goes into the queue before the build. The
   minimum is the highest `min_version` of the installed builds and the new
   build.
2. The core checks free disk space against `size + unpacked_size`.
3. `download.start` with the package, version and revision. The companion takes
   the artifacts from the catalog that it checked, so it never installs a file
   that is not in the signed catalog. It downloads each artifact to
   `downloads/<sha256>.part`, with HTTP range resume. It tries `url`, then each
   mirror (catalog.md 5). A download with no new data for 60 s has failed.
4. It checks `size` and `sha256`. A mismatch deletes the file and fails the
   task.
5. Progress events every 250 ms at most (downloads in the sidebar).
   `task.cancel` stops the task and keeps the `.part` file for resume.
6. The core starts one download at a time. The others wait.
7. After an install, the companion deletes the downloaded files. At start, it
   deletes files in `downloads/` that are older than 7 days.
8. `sysdep.install` downloads the installer into a new folder and checks its
   Authenticode signature: it must be valid, and the organization in the
   certificate must be `authenticode_subject`. No program can change the file
   between this check and its start. Then the companion starts it with admin
   rights and waits. The core checks the version again. If the version is still
   too old, Windows must restart.

### 5.3 Unpack

1. Unpack to `builds/<pkg>/.tmp-<ver>-<rev>-<random>/` with the companion's own
   code for `tar.zst`, `tar.xz`, `tar.gz`, `zip` and `file` (catalog.md 5).
   `strip` and `target` apply.
2. Path rules: refuse absolute paths, `..` parts, device files, and symlinks
   whose target leaves the build folder. A hard link becomes a copy, and only of
   a file that came before it in the same archive.
3. File modes: keep the executable bits from the archive. On macOS, no
   quarantine attribute is set.
4. Relocate: for each entry of the artifact `relocate` list, replace the conda
   placeholder with the build path. Text files: plain replace. Binary files:
   replace and pad with NUL to the same length, as conda does. After a move of
   the data folder, the companion does the same with the old build path.
5. Write `build.json`: package, name, kind, line, version, revision, artifact
   hashes, date, size on disk, the catalog `layout`, `extensions`, `requires`,
   `licences` and `notices`, and `relocated`: the build path and the list of
   step 4, or null. The core reads the paths of the programs from it, so an
   installed build works without the catalog (RT-7).
6. Rename the temporary folder to `builds/<pkg>/<ver>-<rev>/`. A folder without
   `build.json` is not a build and is deleted at the next start.
7. The core applies the new build to the running projects that use the line, and
   restarts the router after an install of Caddy. Then it removes the old build
   of the line. It keeps a build that a project pins. A build that a process
   still uses stays until the next start.

### 5.4 Installed builds

The core finds installed builds by scanning `builds/*/*/build.json` at start.
No separate index file. A line is installed when one of its builds is
installed (RT-1, RT-2).

### 5.5 Tools of a project

- The version line of a tool: Composer 2.2 for PHP 7.0 and 7.1, and Composer 2
  for newer PHP (CMP-1). For a package manager, `node.pm_line` of the project.
  If it is `null`, the newest installed line that works with the Node line. The
  app has a table with the lowest Node line for each line of a package manager.
  It does not select a line that is not in the table.
- `config/projects/<id>/bin/` has one small script for each command of each
  tool, for example `pnpm` (`pnpm.cmd` on Windows). It starts the file of the
  build with the PHP or the Node of the project. If the tool is not installed,
  the script says so in one line and ends with exit code 127. The programs for
  the databases of the project also have a script here (SVC-32). Their option
  files are in `config/projects/<id>/clients/`.
- `PATH` starts with this folder, then the folders of the PHP and Node programs
  and of the tools that are programs (Bun, pnpm 12). Other programs can then
  start `node` or `php` without a shell.

## 6. Core-to-companion protocol

### 6.1 Framing

- JSON-RPC 2.0, one JSON object per line (UTF-8, `\n`), on the companion's
  stdin (requests from the core) and stdout (responses and events).
- Events are JSON-RPC notifications from the companion (no `id`).
- The first call is `hello`. The core sends its `protocol` number. The companion
  and the app ship together, so the numbers must be equal; if they differ, the
  core shows an install error.
- Errors use JSON-RPC error objects with a stable `data.code` string
  (example: `PORT_IN_USE`, `HASH_MISMATCH`, `HELPER_MISSING`) and the tool's
  own message in `data.detail` (NFR-11).

### 6.2 Methods

| Method | Params (short) | Result |
|---|---|---|
| `hello` | `protocol`, `app_version` | `companion_version`, `platform`, `pid` |
| `catalog.refresh` | `cached?` (no network request) | `catalog`, `from_cache`, `fetched_at`, `expired`, `error?` |
| `download.start` | `task`, `package`, `version`, `revision` | `task` (events follow) |
| `task.cancel` | `task` | `ok` |
| `build.remove` | `package`, `version`, `revision` | `ok` (refused if a running child uses it) |
| `ca.ensure` | none | `cert_path`, `fingerprint`, `not_before`, `not_after`, `created` |
| `ca.bundle` | `base?` (CA bundle of the build) | `path`, or `null` if there are no public roots (TLS-21) |
| `cert.issue` | `name`, `hostnames[]`, `force?` | `cert_path`, `key_path`, `not_after`, `issued` (`false`: the current certificate is good) |
| `trust.status` | `certutil?` (from the catalog) | `ca`, and per store: `state` (`trusted`, `not-trusted`, `not-needed`, `needs-certutil`, `unavailable`), `detail?`, `earlier` (Windows: the store has the CA of an earlier installation) (TLS-3) |
| `trust.install` / `trust.remove` | `store` (`keychain`, `windows-user`, `system`, `nss-chrome`, `firefox-profiles`, `firefox-policy`), `certutil?` | the new state of the store. `CANCELLED` if the user says no in the dialog |
| `hosts.read` | none | `entries[]`, `block_ok` (DOM-14) |
| `hosts.apply` | `entries[]` (`host`, `v4`, `v6`): the whole block; an empty list removes it | `ok` (helper on macOS/Linux, direct on Windows) |
| `path.status` | `commands[]` (the names of the shims), `app?` | `state` (`off`, `on`, `changed`), `files[]` (the profiles), `before[]` (`command`, `path`) (7) |
| `path.install` / `path.remove` | `app?` (the program of the app, if a Linux package installed it) / none | `ok` |
| `cli.listen` | none | `ok`; from then on, the event `cli.request` can come (12) |
| `cli.reply` | `id`, `result?` or `error?` | `ok` |
| `ports.acquire` | `http`, `https` | `mode` (`helper` or `direct`), `map[]` (`fd`, `addr`, `port`; empty in `direct` mode). `fd` is the number in the child (9.2) |
| `port.check` | `host`, `port` | `free`, `denied` (the user may not use the port), `pid?`, `program?` (PRJ-35) |
| `proc.start` | process description (4.5) | `pid` |
| `proc.stop` | `id` or `group`, `timeout_ms?` | `ok`, `stopping[]`; `proc.state` tells when each child has ended |
| `proc.restart` | `id` | `pid` |
| `proc.reload` | `id` | `ok`; the child reads its config again |
| `proc.run` | `argv[]`, `cwd?`, `env?`, `timeout_ms?`, `stdin?` (a file in the data folder that the command reads) | `exit_code`, `stdout`, `stderr`, `timed_out`; one short command, for example a config test |
| `proc.list` | none | `children[]` with state, pid, uptime, retries |
| `proc.leftovers` | `programs[]`: the server programs of the builds | `processes[]` with pid and program, that this supervisor did not start |
| `proc.stop-leftovers` | the same | `processes[]` that still run after 5 s and a kill |
| `proc.subscribe` / `proc.unsubscribe` | `id` | `ok` |
| `sysdep.check` | `id` (catalog.md 7) | `version`, or null if a file is missing. Only Windows has system dependencies |
| `sysdep.install` | `task`, `id` | `task`; then the events of `download.start`, with the phase `install` while the installer runs (one UAC prompt). `CANCELLED` if the user closes the prompt |
| `helper.status` | none | `installed`, `responding`, `version?`, `outdated`, `detail?` |
| `helper.install` | none | `ok`; one admin dialog (macOS), `pkexec` (Linux) or UAC (Windows, 9.3). `CANCELLED` if the user closes it |
| `helper.uninstall` | none | `ok`; removes the helper and all its changes, and closes the sockets of `ports.acquire`. No dialog if the helper answers |
| `shutdown` | none | stops all children, then exits |

### 6.3 Events

| Event | Payload |
|---|---|
| `task.progress` | `task`, `phase` (`download`, `verify`, `unpack`), `bytes`, `total` |
| `task.done` | `task`, `ok`, `error?`, `path?` |
| `proc.state` | `id`, `state` (`starting`, `ready`, `running`, `stopping`, `exited`, `backoff`, `failed`), `pid?`, `exit_code?`, `signal?`, `detail?`. The end of a child comes after its last output is in the log, or after 1 s if a process that left the group keeps the output open |
| `cli.request` | `id`, `method`, `params` (12) |
| `proc.output` | `id`, `stream`, `data` (base64) |
| `session.end` | none. The session ends (Windows), or the companion got a signal to end. It comes before the first child stops, so the core does not report the stops as problems. The companion writes the start and the end of this stop to `logs/app/app.log` itself |
| `helper.lost` | `reason` (helper stopped or socket gone) |

### 6.4 Start order of a project (PRJ-31)

The core calls, in this order: builds present → `hosts.apply` (if needed) →
`cert.issue` (if HTTPS and not current) → service instances `proc.start` with
`ready` → PHP workers `proc.start` with `ready` → autostart processes →
project server `proc.start` with `ready` (config test first, WEB-36) → Caddy
reload with the new route (8.2). Stop reverses the order (PRJ-33).

### 6.5 Hosts block

The core compares three lists: the hostnames that the projects need, the ones
that it wrote last (`run/hosts.json`), and the ones in the file (`hosts.read`).
It does this at app start, at start and stop of a project, and after a change
of a project or of the setting `network.hosts_file` (DOM-16).

- The file has what the projects need: nothing to do.
- The app never wrote hostnames, and no project needs one: nothing. The block
  can be from a different data folder.
- The projects need other hostnames than the last time: `hosts.apply`.
- Only the file is different: something else changed it. The UI offers the
  repair, and the core does not write (DOM-14).
- `HELPER_MISSING` or `PERMISSION_DENIED`: the project starts, and the UI shows
  the hostnames that do not resolve (SYS-5).

When the app quits, the hostnames of `remove` projects leave the file (DOM-12).

## 7. Shims

- `<data>/shims/webstack` (`webstack.exe`) is a copy of the companion. The core
  writes it again when the companion of the app is different. PHP also uses it
  to refuse mail.
- The folder has one entry per shimmed command (CLI-11). On macOS and Linux
  each entry is a symlink to `webstack`. On Windows each entry is a hard link,
  or a copy if hard links fail. Windows does not replace a program that runs:
  the core gives it the ending `.old`, and removes it at a later start.
- The companion sees its program name (`php`, `node`, ...) and runs in shim
  role. Steps:
  1. Read `shim-index.json` in the folder above its own folder.
  2. Find the project whose `root` is the longest prefix of the current folder.
  3. Pick the program: of the project, else the default version, else the next
     match on `PATH` that is not in `shims/` (CLI-13).
  4. Set the environment of the scope, with its folders first on `PATH`.
  5. macOS and Linux: `execve` the real program (no extra process; signals and
     exit code pass unchanged, CLI-16). Windows: start the child in the same
     console with the same command line, wait, and return its exit code.
     Ctrl+C reaches both, and the shim ignores it. The child is in a job, so it
     ends if something ends the shim.
- Missing build: one line on stderr, exit code 127 (CLI-15).
- Budget: 30 ms (NFR-3). The shim does no network, no catalog read, no
  directory scan; one file read and one exec. A test measures it on each
  platform.
- `npm install -g`: the core writes the file `npmrc` in the npm package of each
  Node build, with `prefix` = `<data>/npm`. This is the npm config with the
  lowest priority, so the config of the user wins. The folder of the commands is
  on `PATH`: `npm/bin`, or `npm` on Windows. On Windows, `npm` removes the
  PowerShell scripts in it that have a `.cmd` file, because Windows blocks them
  by default.
- `PATH` (CLI-10): `path.status`, `path.install` and `path.remove` of the
  companion. `shims/` and the folder for global npm commands go to the start of
  `PATH`.
  - macOS and Linux: marker lines at the end of the profile of the user's shell:
    `.zshrc` (in `$ZDOTDIR`), `.bashrc` (on macOS, the first of `.bash_profile`,
    `.bash_login` and `.profile`) or `fish/config.fish`. The profiles of the
    other two shells get them if the files exist. The lines do nothing if the
    shims folder does not exist. If a Linux package installed the app, they also
    do nothing without its program in `/opt`.
  - Windows: the first entries of the user `Path` in the registry
    (`HKCU\Environment`), then `WM_SETTINGCHANGE`. The type of the value and
    the other entries stay as they are.
  - The check asks a new shell of the user for its `PATH` (at most 10 s), or
    Windows for the environment of a new process. It reports each program that
    comes before a shim.
  - The app does not change the system `Path` of Windows.

## 8. Front router (Caddy)

### 8.1 Lifetime

Caddy runs while the app runs, also when no project runs. Reason: hosts entries
stay while a project is stopped, so the router must answer with the "project
stopped" page (WEB-7) and the "no such project" page (WEB-8). Idle cost is a few
MB and no CPU (NFR-1).

### 8.2 Configuration

- The core writes `config/caddy/Caddyfile` and reloads Caddy through the admin
  Unix socket (`caddy reload --address unix/<run>/caddy-admin.sock`). Reload
  keeps the passed sockets. On Windows, the core sends the file to the admin
  endpoint on a free loopback port, with a secret as the host name.
- Global options: `admin unix//…`, `persist_config off`, `skip_install_trust`,
  `storage file_system <data>/config/caddy/storage`, `auto_https off`,
  `cert_issuer acme` (not used), `servers { protocols h1 h2 }`, `default_bind
  127.0.0.1 [::1]` without passed sockets. Environment: `XDG_DATA_HOME`,
  `XDG_CONFIG_HOME` in `config/caddy/`.
- Listen: with the helper, `bind fd/N …` lines from the port map. The router is
  then ready when its admin socket answers, because the passed sockets accept
  connections before Caddy runs. Without the helper (SYS-5): the ports of the
  settings (APP-33) if the user may open them, else the first free ports from
  8080 and 8443. After the install of the helper, the router starts again on the
  ports of the settings. Windows: Caddy binds `127.0.0.1` and `[::1]` on 80/443
  directly. A system without IPv6 gets no `[::1]`.
- One site block per running or stopped project. TLS: `tls <cert> <key>` from
  `certs/<id>/`. Routes: hostnames → `reverse_proxy 127.0.0.1:<server port>`;
  dev server hostnames → the process port.
- Project that starts: `respond` with a page that says so. It has no button, and
  the browser loads it again each second (`<meta http-equiv="refresh">`).
- Stopped project: `respond` with the stopped page (HTML in the Caddyfile). Its
  button sends `POST /.webstack/start` to the hostname of the project. Caddy
  sends this request to a server of the core on a free loopback port, with the
  project ID and a key that is new at each app start. The core accepts it only
  if `Origin` is the origin of the page itself. After the start, or after 2
  seconds, it redirects to the page that the user wanted. No website can show
  the page in a frame (`frame-ancestors 'none'`).
- Unknown host: catch-all site with the "no such project" page.
  Upstream down: `handle_errors` with the WEB-9 page.
- Forwarded values: `X-Forwarded-Proto`, `X-Forwarded-For`, `Host` kept.
  nginx and Apache configs trust only `127.0.0.1` and `::1` for these and set
  `HTTPS=on` for PHP (WEB-4).
- Proxy mode: Caddy sends the requests to nginx or Apache, and that server sends
  all of them to the process, also those for hidden and PHP files. The settings
  of the form that are not for files stay active. The addresses of the processes
  are in the managed file, so a manual config continues to work after a change
  of a port. If the process does not answer, the server shows the WEB-9 page.
- Apache with HTTPS: `managed.conf` has a second port with `mod_ssl` and the
  project certificate, and Caddy sends the HTTPS requests there. Caddy does not
  check this certificate, because the connection stays on loopback. The core
  takes a free internal port at each start and does not save it. The config has
  a fingerprint of the certificate, so Apache loads a new one.

### 8.3 Internal ports

- Hops behind Caddy use loopback TCP: project server, `php-cgi` workers
  (Windows), processes that serve HTTP, service instances. Exception: PHP-FPM
  uses a Unix socket.
- Port range: `20000–29999` by default (APP-33). The core assigns a port at
  creation and stores it in the project or instance file, so it is stable
  (PROC-10). Before each start, `port.check`; if taken, the core assigns a new
  free port and saves it (internal ports are not user-visible), except for
  ports the user fixed (PRJ-35 message).
- The first instance of a service gets its standard port (3306, 5432, 6379;
  Mailpit 1025 SMTP and 8025 UI) (SVC-14). If the port is taken or belongs to
  another instance, the instance gets the next free port.
- The port of an instance is in the files of projects, for example `.env`. So
  the core does not change it by itself: if a different program has the port at
  the start, the instance fails with the PRJ-35 message.
- While a part, a service or the router cannot start because a different program
  has its port, the core calls `port.check` every 5 s. When the port is free, it
  starts the part again, if something still needs it.

### 8.4 Service instances (section 10 of the functional spec)

- **Config.** The core writes the server config to `config/instances/<id>/` at
  each start. It includes the override file of the user as the last line
  (SVC-15). The server reads no config from other places. It listens on
  `127.0.0.1`, and on macOS and Linux also on a socket in `run/`, except
  Mailpit.
- **First start.** The core makes the data in `data/<id>.new` and gives the
  folder its name when it is complete. So a folder that is not complete is
  never used. The core deletes it and starts again.
- **Administrator** (SVC-22). MySQL and MariaDB set the password of `root` from
  a file at each start (`--init-file`). PostgreSQL gets it from a file at
  `initdb`. Passwords are never in the arguments of a program, because other
  users of the computer can see them: the client programs read a file or an
  environment variable.
- **Accounts** (SVC-20). When an instance is ready, the core runs one SQL file
  that makes the databases and the account of the project if they do not exist,
  and sets the password and the login method. It does this at each start of the
  project. So a database that a program deleted comes back empty, and an
  instance with new data works immediately.
- **Lifetime** (SVC-13). An instance runs while a project that uses it runs,
  while it is pinned, or while the user started it. A restart of a project does
  not restart its databases. Project start waits until its instances are ready;
  project stop does not wait for them.
- **Stop**. The catalog gives the method: a signal, or a command with `{port}`,
  `{user}` and `{data}`.
- **MySQL and MariaDB**. The servers open their port before they read all of
  their settings, so the ready check waits for the first bytes of a connection.
- **PostgreSQL**. The server opens its port before it accepts clients, so the
  core also waits for the state `ready` in `postmaster.pid`. On Windows, the
  server runs without administrator rights.
- **Import** (SVC-30). The core copies the file to `run/` and removes what
  belongs to the old server: `USE`, `CREATE DATABASE`, `DEFINER`, GTID settings,
  owners and rights. A dump with more than one database is refused. Then the
  account of the project imports the file. Plain, gzip and `pg_dump` custom
  formats are possible.
- **Move** (SVC-33). The core installs the target build if necessary, starts
  both instances, and makes the account in the target. Then it exports each
  database as the administrator and imports it as the account of the project,
  with the same filter as an import. The files of the project and of the
  instances change only after the last import. If a step fails, the core removes
  what it made in the target. What the project writes during the move stays only
  in the source.
- **Mail** (SVC-41). `php.ini` of a project with Mailpit has `sendmail_path`
  with the program of Mailpit (macOS, Linux) or `SMTP` and `smtp_port`
  (Windows). In a project without Mailpit, `sendmail_path` is `webstack
  block-mail <mark> <log> -t` on all systems. This role of the companion reads
  the mail, adds a line to `php-error.log`, makes the file
  `run/blocked-mail/<project>` and exits with code 1, so `mail()` returns
  `false`. On Windows the code is -1, because PHP before 8.5 accepts all others.
  The core watches the folder and sets `mail_blocked` in the status of the
  project. It deletes the file when the user closes the message or adds Mailpit,
  and deletes all of them at its start. This also works for commands while the
  project is stopped.

## 9. Helper (macOS, Linux)

### 9.1 Install

| | macOS | Linux package | Linux AppImage |
|---|---|---|---|
| Binary | `/Library/PrivilegedHelperTools/dev.webstack.helper` | `/usr/libexec/webstack/webstack-helper` | `/usr/local/libexec/webstack-helper`, copied by the step |
| Service | `/Library/LaunchDaemons/dev.webstack.helper.plist` | `webstack-helper.service` in `/usr/lib/systemd/system/` | same unit in `/etc/systemd/system/`, written by the step |
| Install step | one admin dialog (`osascript … with administrator privileges`) | package installs binary and unit; the first-run step runs one `pkexec` (polkit action `dev.webstack.setup-helper`) to set the user and enable the unit | one `pkexec` step: copies binary and unit, then the same setup |
| Allowed user | uid in the plist arguments | uid in `/etc/webstack/helper.conf`, written by the `pkexec` step | same |

- The root step is `webstack-helper install --uid <n>`: copy binary, write unit
  or plist, start service. The helper then adds the CA to the Linux system store
  and Firefox policy with no other prompt.
- The companion copies itself to `<data>/run/` for the root step (on macOS, to
  `run/` in the default data folder), because root cannot read an AppImage
  mount, and on macOS root cannot run a file from a folder such as Downloads.
  The copy is deleted after the step.
- The AppImage files are in `/usr/local` and `/etc`, so they do not touch the
  files of a package, and they work where `/usr` is read-only.
- The app cannot change the text of the dialog on macOS and with the AppImage,
  so the UI explains it before the dialog opens.
- An AppImage installs no desktop file. GNOME with Wayland then shows a general
  icon for its window, because it finds the icon only through this file. This is
  a limit of AppImages. The packages do not have it.
- After the removal of the helper, the companion closes the sockets that it got
  from it, and the router starts again on its other ports.
- The helper needs systemd on Linux. Without it, the app runs in the reduced
  form (SYS-5).
- Package removal first runs `webstack clean-up`, which deletes the private key
  of the local CA of each user (`ca/root-key.pem`). Root starts one process for
  each user that has a data folder, with the rights of this user. It uses the
  default path, `~/.local/share/webstack`, and the path in
  `~/.config/Webstack/data-folder.json`, and does not follow a link at `ca/`. If
  a folder does not answer in 5 s, or the selected folder does not exist, the
  removal continues, and the message tells the user to delete the key. The
  removal does not know `WEBSTACK_DATA`, `XDG_DATA_HOME` and `XDG_CONFIG_HOME`
  of a user.
- Then it runs `webstack-helper uninstall` (SYS-6). It does not change other
  files of the users, and prints a message about them. These changes stay:
  - The lines in the profiles of the shells and the start file in
    `~/.config/autostart`. They do nothing without the app.
  - The data folder, and the trust in the local CA in the stores of the user
    (Chromium and Firefox). To remove the trust, use "Remove all system changes"
    before the removal. Or delete the certificate that starts with `Webstack
    Local CA` in the settings of the browser. After the removal, nobody can use
    this CA. If a new installation adds its CA to the same store, it replaces
    the old one.
- Upgrade: when `helper.status.version` differs from the companion version,
  the app asks to update (same install step).
- systemd hardening: `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`,
  `NoNewPrivileges`, `ProtectSystem=strict` with `ReadWritePaths` for `/etc`
  (hosts file, CA store, Firefox policy), `/run` and the two folders in
  `/usr/local` that the helper changes, `ProtectHome`, `PrivateTmp`,
  `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`.

### 9.2 Wire protocol

- Socket: `/var/run/dev.webstack.helper.sock` (macOS),
  `/run/webstack-helper.sock` (Linux). Mode 0666; the helper checks the peer uid
  (`LOCAL_PEERCRED` / `SO_PEERCRED`) against the allowed uid on each connection.
- One request per connection. Frame: 4-byte big-endian length, then JSON.
  Answer: same frame; for `ports.bind` the file descriptors come in the same
  `sendmsg` as `SCM_RIGHTS`. The helper closes its copies only after the client
  has closed the connection, because macOS can break a socket that the sender
  closes before the receiver has it.
- The supervisor is the only client. It keeps the received sockets open for
  its whole life. A child with `"sockets": true` in `proc.start` (Caddy)
  inherits them with the same numbers at each start, so a Caddy restart needs
  no helper call.
- macOS shows a socket only to its user and to root. If a port is in use and the
  companion cannot see the program, it asks the helper (`port.program`).
- `ports.acquire` calls the helper only for ports that the user cannot open. If
  one router port needs the helper, the companion opens the other one itself,
  so Caddy gets both as sockets.
- Without a helper, the calls that need it give `HELPER_MISSING`. A helper of
  another user counts as missing.

| Command | Request | Answer |
|---|---|---|
| `version` | `{}` | `{ "version": "0.1.0", "uid": 501 }` |
| `hosts.set` | `{ "entries": [ { "host": "shop.test", "v4": true, "v6": true } ] }` | `{ "ok": true }` |
| `ports.bind` | `{ "ports": [443, 80] }` | `{ "map": [ { "fd": 0, "addr": "127.0.0.1", "port": 443 }, { "fd": 1, "addr": "::1", "port": 443 }, … ] }` + fds |
| `port.program` | `{ "port": 80 }` | `{ "pid": 412, "program": "httpd" }`; both are null if no program has the port (macOS only) |
| `ca.install` | `{ "pem": "-----BEGIN CERTIFICATE-----…" }` | `{ "stores": ["system", "firefox-policy"] }` (Linux only) |
| `ca.remove` | `{}` | `{ "ok": true }`; removes the CA that `ca.install` added (Linux only) |
| `uninstall` | `{}` | removes hosts block, CA, policy, unit/plist, binary |

The request object also has `"command"` with the name of the command. A failure
gives `{ "error": { "code": "INVALID", "message": "…" } }`.

Validation (SYS-3):

- `hosts.set` replaces the whole block between `# BEGIN Webstack` and
  `# END Webstack`. Each host must match the DNS name rule (DOM-3), max 253
  bytes, max 1000 entries. Addresses are only `127.0.0.1` and `::1`. The
  helper writes the new file to a temporary file in `/etc`, then renames it.
  After the write it flushes the name cache (`dscacheutil -flushcache` and
  `killall -HUP mDNSResponder` on macOS; `resolvectl flush-caches` if present
  on Linux) (DOM-15).
- `ports.bind`: only 80 and 443, only loopback addresses, `IPV6_V6ONLY` on.
  The fd index in the map is the index in the `SCM_RIGHTS` array.
- `ca.install`: one PEM certificate, max 8 KB: a root CA (`CA:TRUE`, issuer =
  subject) with a name that starts with `Webstack Local CA` (section 10). The
  helper keeps it in `/etc/webstack/ca.crt`, where the Firefox policy points,
  and replaces an older one. It adds it to the system store as follows (`trust
  anchor --store` where p11-kit has a writable store; else
  `/usr/local/share/ca-certificates/webstack.crt` and `update-ca-certificates`),
  with tools by fixed path, and writes the Firefox policy files.
- No command takes a path or a program name.

### 9.3 Windows

No helper. The core does hosts edits through `hosts.apply` in the companion,
which writes the block directly (the user has Modify rights). CA trust:
`CurrentUser\Root` with one Windows dialog.

Windows reads the hosts file again when it changes. But a lookup during the
write can put "unknown" in the name cache for minutes, and `ipconfig /flushdns`
needs admin rights. So `hosts.apply` sets the modification time of the file
again after the write, which clears the cache. Then it looks up the hostnames
and does this again until Windows finds them, for 3 seconds at most. If one is
still unknown, the UI shows it with the repair action (DOM-15).

The companion methods `helper.install` and `helper.uninstall` give and remove
the right to change the hosts file. They run `icacls` with one UAC prompt.
`helper.status` tells if the user has the right. The UAC dialog shows the name
`icacls.exe`, so the UI explains this name before the dialog opens. The UI
speaks of a permission and not of a helper.

The dialog for the CA belongs to the companion, which has no window. The
companion puts it in front of all other windows (`HWND_TOPMOST`). Windows does
not let a process in the background do this or change the active window, so the
companion also minimizes and restores the dialog one time. This makes it active.

Uninstallation (`app/build/installer.nsh`). `webstack data-folder` tells the
uninstaller the path of the data folder. Before it deletes the app, the
uninstaller deletes `run/hosts.json`, so a new installation writes the hosts
block again (6.5). Then it runs commands of the companion:

| Step | With windows | Silent (`/S`) |
|---|---|---|
| `webstack clean-up`: hosts block | Removed | Removed |
| `webstack clean-up`: permission for the hosts file | Removed, one UAC dialog | Stays, but removed if the uninstaller runs with admin rights |
| `webstack clean-up`: folders in the user `Path` | Removed | Removed |
| `webstack clean-up`: each CA with the name of Webstack in `CurrentUser\Root` | Removed, one Windows dialog each | Stays |
| `webstack clean-up`: private key of the local CA | Deleted | Deleted |
| `webstack delete-data <dir>`: data folder | The user decides. The default is to keep it | Stays |
| `%APPDATA%\Webstack` (cache of the app window, `data-folder.json`) | Deleted with the data folder | Stays |

- `webstack clean-up --dialogs` tells which of these changes need a dialog. The
  uninstaller explains them in one message before the first dialog.
- If the user says no in a dialog, the uninstaller shows what is still there.
- A silent uninstallation writes what is still there to `logs/uninstall.log` in
  the data folder. Its exit code does not say this, because the uninstaller of
  NSIS continues in a copy of itself.
- `delete-data` deletes only the files of section 3.2. Other files in the data
  folder stay, for example a project of the user.
- An update runs the old uninstaller with `--updated`, and does none of this.
- If the app is open, the installer and the uninstaller ask the user, then close
  it with `webstack.exe --quit` and wait until its servers have stopped.
- To remove by hand what a silent uninstallation leaves: install the app again
  and use "Remove all system changes", or remove `Webstack Local CA` in
  `certmgr.msc`, run `icacls %SystemRoot%\System32\drivers\etc\hosts /remove:g
  %USERNAME%` as administrator, and delete the two folders. For many computers,
  use `certutil -user -store Root` to find the serial number of the certificate,
  and then `certutil -user -delstore Root <serial number>`, as the user.
- The installer deletes the copy of itself that electron-builder keeps for
  automatic updates.

## 10. Certificates

- CA: ECDSA P-256 with rcgen, valid 10 years, name `Webstack Local CA
  <user>@<host>`, path length 0, key 0600. Created on the first `ca.ensure`.
  Replaced when its files are damaged or fewer than 30 days remain, or when its
  key is missing; the stores must then trust the new CA. "Remove all system
  changes" also removes an earlier CA from the stores.
- On Windows, `ca/` and each folder in `certs/` have their own access list
  (the user and the system). Administrators have no access.
- Leaf per project: ECDSA P-256, SANs = all hostnames plus dev server hostnames,
  397 days, new when hostnames change or fewer than 30 days remain (TLS-12).
  `cert.issue` makes this check. The core calls it for each project with HTTPS
  on, also for stopped projects: at app start, after each change of a project,
  and every 6 hours. After a new certificate it reloads Caddy.
- Trust per platform: macOS login keychain (`security add-trusted-cert -r
  trustRoot -p ssl`; it adds the certificate before the password dialog, so the
  companion deletes the certificate again if the user cancels); Windows
  `CurrentUser\Root`; Linux system store and Firefox policy through the helper,
  Chrome NSS and existing Firefox profiles per user with catalog `certutil`. macOS Firefox profiles: catalog `certutil`, profiles
  from `profiles.ini`, skip profiles with no `cert9.db`. Without the catalog
  `certutil`, macOS and Linux use the one on `PATH`. If there is none, the store
  has the state `needs-certutil`, and its "Trust" action first downloads the
  package `certutil`.
- A Firefox profile needs no CA of its own when Firefox trusts the CA through
  the login keychain (macOS) or the policy (Linux). Then the state is
  `not-needed`.
- `system` and `firefox-policy` are one helper command, so a change of one
  changes the other. The state comes from the files, with no helper call.
- Tooling trust (TLS-20, TLS-21): `NODE_EXTRA_CA_CERTS=<data>/ca/root.pem` for
  processes, tasks, terminal and shims, or `<data>/ca/node-ca.pem` if the system
  has its own `NODE_EXTRA_CA_CERTS`. PHP: the companion writes
  `<data>/ca/php-ca.pem` at each start and the core sets `openssl.cafile` and
  `curl.cainfo` to it. Content: the build `cafile` (macOS, Windows) or the first
  system bundle that exists (Linux), plus the local CA.

## 11. Dev server hostname

A process marked "serves HTTP" can get an extra hostname (PROC-16).

- Default name: `<command-id>.<primary hostname>` (example `vite.shop.test`).
  The user can change it.
- The hostname goes into the hosts block and the project certificate. No other
  project can use it. If the primary hostname changes, a hostname below it
  changes too.
- Caddy routes it straight to the process port (no project server), with
  WebSocket pass-through.
- The process gets `PORT` and the extra variable
  `WEBSTACK_DEV_URL=https://vite.shop.test`, so Vite can use it as
  `server.origin`. The project screen shows a copyable Vite config snippet for
  this. Hot reload needs no setting, because the client of Vite connects to the
  hostname that it came from.
- Without `server.origin`, the Vite plugin of Laravel puts a local `http` address
  in the page, for example `http://[::1]:5173`. Chrome loads these files on an
  `https` page, but Safari blocks them. On macOS, the app watches the file `hot`
  in the document root of each PHP project with HTTPS. If its address is `http`,
  the project screen shows the line for the Vite config. "Close" hides the
  message until the app starts again.
- The pages of the project load scripts from this hostname. The router accepts
  their origins (`Access-Control-Allow-Origin`), because Vite accepts only
  `localhost`.

## 12. `webstack` command and core socket

- The program is `<data>/shims/webstack`. It finds the data folder from its own
  location. If it is in a different folder, it uses the data folder of the app
  (3.1).
- `list`, `which`: the command reads `shim-index.json`; no app needed (CLI-14).
  `list` also shows the states if the app runs. `which` writes the program to
  stdout and the reason to stderr.
- `status`, `start`, `stop`, `restart`, `open`: the command asks the core. The
  companion of the app listens, after the core calls `cli.listen`. It sends the
  event `cli.request` to the core and gets the answer with `cli.reply`.
  - macOS and Linux: Unix socket `<data>/run/core.sock`, mode 0600. The
    companion also checks the user of each connection. If the path is too long
    for a socket, `run/core.sock.path` has the path of the socket.
  - Windows: named pipe `\\.\pipe\webstack-<user SID>-<hash of the data
    folder>`, with an ACL for the current user only, and not through the network
    (CLI-21).
- One request for each connection, with the framing of section 6.1. Methods:
  `project.list`, `project.status`, `project.start`, `project.stop`,
  `project.restart`, `project.open`.
- A project is an ID, or a name that only one project has. Without it, the
  command uses the project of the current folder.
- Exit codes: 0 done, 1 error, 2 wrong use, 3 "Webstack is not running. Start
  the app.", 127 (`which`) no program.

## 13. Repository layout

One repository, two workspaces: a pnpm workspace for TypeScript and a Cargo
workspace for Rust.

```
webstack/
├── package.json              scripts only; pnpm workspace root
├── pnpm-workspace.yaml
├── .node-version             Node LTS, the same major as Electron's Node
├── Cargo.toml                Rust workspace
├── rust-toolchain.toml       pinned stable Rust
├── app/                      Electron app (TypeScript)
│   ├── electron.vite.config.ts
│   ├── electron-builder.yml  dmg, nsis, deb, rpm, pacman, AppImage
│   ├── src/
│   │   ├── main/             the core
│   │   │   ├── apps/         find and open other apps, such as editors and terminals
│   │   │   ├── catalog/      runtimes from the catalog, installed builds
│   │   │   ├── certs/        certificates of the projects
│   │   │   ├── companion/    start the companion, JSON-RPC client
│   │   │   ├── config/       generators: Caddyfile, nginx, Apache, php.ini
│   │   │   ├── desktop/      main window, tray, notifications, quit question
│   │   │   ├── diagnostics/  diagnostics file for a bug report
│   │   │   ├── editor/       files and windows of the config editor
│   │   │   ├── git/          git state of a project
│   │   │   ├── ipc/          typed handlers for the renderer
│   │   │   ├── logs/         log of the app, log reader
│   │   │   ├── projects/     project registry, detection, version files
│   │   │   ├── runtime/      start and stop of projects, commands, environment
│   │   │   ├── services/     databases, cache and mail: instances, clients, dumps
│   │   │   ├── shims/        shims folder, shim-index.json, command path
│   │   │   ├── storage/      data folder, its move, settings, JSON files
│   │   │   ├── system/       hosts file, ports, helper, system checks
│   │   │   ├── cli.ts        answers the `webstack` command
│   │   │   ├── core.ts       the parts of the core that keep state
│   │   │   └── index.ts      entry point
│   │   ├── preload/          contextBridge: the only API of the renderer
│   │   ├── renderer/         Vue 3 UI
│   │   │   ├── components/      parts for more than one screen, on Nuxt UI
│   │   │   ├── editor/          config editor window, with its own page
│   │   │   ├── move/            window of the data folder move, with its own page
│   │   │   ├── screens/         one folder for each screen
│   │   │   ├── stores/          Pinia
│   │   │   └── router.ts
│   │   └── shared/           types for main and renderer
│   │       └── rpc/          generated from Rust; do not edit
│   ├── resources/            icons; the companion binary is copied here at build
│   └── tests/
│       ├── unit/             Vitest
│       ├── e2e/              Playwright Electron tests
│       ├── helpers/          test catalog and programs for the tests
│       └── data-folders/     files of released versions
├── companion/                Rust
│   ├── webstack/             binary crate: one executable, all roles; tests/ has the integration tests
│   ├── catalog/              catalog types, minisign check, download, unpack
│   ├── supervisor/           process control: linux.rs, macos.rs, windows.rs
│   ├── helper/               root service commands, port map
│   ├── certs/                CA and certificates, trust stores
│   ├── shim/                 version resolution from shim-index.json
│   ├── cli/                  the `webstack` command and its connection to the app
│   ├── path/                 shell profiles and the user `Path`
│   └── rpc/                  JSON-RPC message types
├── schema/                   copy of the catalog schema (ci.md 6)
├── scripts/                  build, licence, icon and CI scripts
├── docs/                     documents
├── .github/workflows/        ci.yml, integration.yml, public-text.yml, release.yml
├── AGENTS.md                 short guide for coding agents
└── CONTRIBUTING.md
```

The binaries and the catalog come from a different repository,
`webstackapp/webstack-binaries`.

- electron-vite builds `main`, `preload` and `renderer`. electron-builder makes
  the installers.
- The renderer has no Node access (`contextIsolation`, `sandbox`,
  `nodeIntegration: false`). It talks to the core only through `preload`.
- Libraries are crates, so `cargo test` can test each part alone. Only the
  `webstack` crate has a `main`.
- The messages between core and companion (section 6) are Rust types in the
  `rpc` crate. `ts-rs` makes the TypeScript types in `app/src/shared/rpc/`, and
  they are committed. `ci.yml` fails if they are not current.
- The catalog client (section 5) is the `catalog` crate. The contract with the
  binaries repository is the JSON Schema `schema/catalog-v1.schema.json` there.

## 14. The app without its window

- **Tray.** On Linux, an icon needs a host. The core reads the property
  `IsStatusNotifierHostRegistered` of `org.kde.StatusNotifierWatcher` with
  `busctl --user` at the start and each time the main window closes. Without a
  host, it minimizes the window. At login it waits at most 10 s for a host.
  While there is no icon, `busctl --user monitor` tells the core when a host
  starts, and the core then makes the icon. GNOME minimizes only a window that
  is on the screen, so the window shows for a short time. On Wayland, an app
  cannot restore its minimized window, so the core hides the window and shows it
  again.
- **Menu.** On Linux, the windows show no menu bar, but its shortcuts work.
- **Icons.** `app/resources/tray` has three states: nothing runs, projects run,
  problem. macOS gets template images, which it colours itself. The icon of the
  app is in `app/build`. `scripts/icons.mjs` draws all of them. The master is
  `scripts/icon.svg`. The tray icons, and the app icon up to 32 px, have their
  own drawings with each edge on a pixel. macOS makes its small sizes from the
  large one. On macOS, the icon in the menu bar comes 2 s after the start.
- **Dock.** The app starts without a Dock icon (`LSUIElement`), because a "hide"
  during a start at login can have no effect. The core shows the icon before it
  opens a window, and hides it 1.5 s after the last window closed. Electron
  ignores an earlier "hide" after a "show".
- **Start at login.** macOS: `SMAppService` through `setLoginItemSettings`.
  Windows: a value in the `Run` key of the user, with the name
  `dev.webstackapp.webstack`. Linux: `~/.config/autostart/webstack.desktop`. A
  desktop can keep this file and turn it off with `Hidden=true` or
  `X-GNOME-Autostart-enabled=false`. The switch then shows off. After a restart
  of the computer, macOS can open the app before its login item does, and then
  `wasOpenedAtLogin` is false. So the core also looks at the age of the session,
  and ignores a second start in the first 15 s.
- **Quit.** The question comes in `before-quit`. `webstack.exe --quit`, a
  signal, and the `shutdown` event of macOS quit without it. Windows sends no
  `before-quit` at the end of the session.
