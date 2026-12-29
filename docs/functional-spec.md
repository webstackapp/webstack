# Functional specification

This document says what the app does. How it is built (process layout, storage
format, protocols) is in [architecture.md](architecture.md). This document names
technical choices only where they change what the user sees.

Each requirement has an ID (`PRJ-3`, `WEB-12`, ...). The code, the tests and the
other documents refer to it. Do not use an ID again for a different requirement.

## 1. Purpose and goals

Webstack lets a developer keep many local web projects, each with its own PHP
version, Node version, web server configuration, hostname, certificate,
services and background commands, and start or stop any of them with one click.

Goals:

1. A project created from a git URL or an existing folder is reachable at
   `https://<its-hostname>` within minutes, with no manual installs.
2. Different projects use different PHP and Node versions at the same time
   without interfering with each other or with anything installed system-wide.
3. Common web server settings are changed in a form; unusual ones are changed by
   editing the real config file in the app's built-in config editor, or in an
   external editor, both one click away.
4. `php`, `composer`, `node`, `npm` and friends resolve to the project's
   versions in any terminal and in VS Code.
5. The app stays out of the way: it does not write into project folders, and
   does not replace the code editor used for development (VS Code), the
   terminal, the git client or the database client.

## 2. Not part of the app

- Docker or any container backend.
- Scaffolding new framework applications.
- An editor for project source code, a terminal emulator, a database browser or
  a full git client. The built-in config editor (section 7.5) is only for the
  app's own config files.
- Deployment, remote sync, public tunnels or sharing a site on the internet.
- Team features: shared project configuration, accounts, cloud sync.
- Wildcard subdomains (the hosts file cannot have them).
- Intel Macs, Windows on ARM, Linux on ARM.
- Runtimes other than PHP and Node (Python, Ruby, Go, Deno as a managed
  runtime).
- Automatic backups of databases.

## 3. Glossary

| Term | Meaning |
|---|---|
| Project | A folder on disk registered in the app, plus its settings. |
| Project root | The project's folder. |
| Document root | The folder inside the project root that the web server serves. |
| Runtime | PHP or Node. |
| Version line | The granularity a project pins: a PHP minor (8.3) or a Node major (22). |
| Build | A concrete installed binary set for a version line (PHP 8.3.14). |
| Tool | A managed command-line program that is not a runtime: Composer, pnpm, Yarn, Bun. |
| Serving mode | How requests are answered: **PHP**, **Proxy** (forwarded to a project process) or **Static**. |
| Front router | The app-owned server on ports 80/443 that terminates HTTPS and routes by hostname. |
| Project server | The nginx or Apache instance that belongs to one project. |
| Service | A supporting server: MySQL, MariaDB, PostgreSQL, Redis, Mailpit. |
| Instance | One running copy of a service with its own data folder and port. **Shared** (per version line, used by many projects) or **dedicated** (owned by one project). |
| Process | A long-running command supervised for a project (`npm run dev`, a queue worker). |
| Task | A saved command run on demand that is expected to exit (`composer install`). |
| Preset | A set of default settings for a kind of project (Laravel, WordPress, Next.js, ...). |
| Shim | A small executable on the user's `PATH` named like a real tool (`php`) that runs the right version for the current folder. |
| Helper | The minimal privileged component that performs the few operations needing admin rights. On macOS and Linux: a root service that runs the companion in helper role. On Windows: no service; one admin step gives the user write access to the hosts file. |
| Companion | The small native program (Rust) next to the app. It is the shim, the helper and the process supervisor. |
| Catalog | The remotely maintained list of installable runtime, tool and service builds per platform. The app bundles no such builds. |

## 4. Platforms

| Platform | Role | Notes |
|---|---|---|
| macOS, Apple Silicon | First-class; developed and tested here first | PHP 7.0 and newer; macOS 15 or newer |
| Linux x64 | In scope; tested on CachyOS (Arch), Debian 13 (GNOME, Wayland) and an Ubuntu LTS | Binaries must not depend on distro packages. PHP 7.2 and newer. glibc 2.35, 2.36 from 2027 |
| Windows 11 x64 | In scope; tested in a Windows 11 VM. The app also works on Windows 10, but it is not tested there | PHP 7.0 and newer. Needs the Microsoft VC++ 2015-2022 x64 runtime |

- **PLT-1** Every feature in this document must work on all three platforms
  unless the requirement names an exception.
- **PLT-2** The app must run without admin rights. Admin rights are requested
  only for the operations in section 15.
- **PLT-3** Minimum systems: Windows 11, macOS 15, Linux with glibc 2.35 (2.36
  from 2027). On Windows 10, the app says one time that it is not tested there.
  A newer version of the app can raise them.
- **PLT-4** Missing system dependencies (for example the VC++ runtime on
  Windows, at a minimum version) are found by the app and offered for install.
  The app never installs them without the user.

## 5. Projects

### 5.1 What a project is

- **PRJ-1** A project must have: a display name, a unique immutable ID (a slug
  derived from the name at creation), and a project root path.
- **PRJ-2** A project must have exactly one serving mode: PHP, Proxy or Static.
  A project serves one site, with several hostnames and extra proxy routes. Two
  unrelated sites are two projects that run at the same time.
- **PRJ-3** A project may have a PHP version line and may have a Node version
  line, independently. PHP mode requires a PHP version line. A PHP project with
  a Node version line (for asset building) is a normal case.
- **PRJ-4** A project must have: a project server type (nginx or Apache), one or
  more hostnames, an HTTPS setting, a list of attached services, a list of
  processes and tasks, and a list of environment variables.
- **PRJ-5** All project settings are stored in app storage. The app must never
  create, modify or delete files inside a project root, with two exceptions the
  user triggers explicitly: cloning or initialising a git repository at
  creation, and commands the user runs as processes, tasks or in a terminal.
- **PRJ-6** Any number of projects must be able to run at the same time.

### 5.2 Creating a project

- **PRJ-10** A project must be creatable from: (a) a new empty folder, (b) an
  existing folder, (c) a git URL cloned into a new folder.
- **PRJ-11** Creation is one page: source, name, location, and a summary of the
  detected or default settings: preset, runtimes, web server, hostname and
  HTTPS, services. The user can change each setting. Every setting has a
  sensible default so that accepting all defaults produces a working project.
- **PRJ-12** For (a) and (c) the default location is `<projects folder>/<slug>`;
  the projects folder is an app setting.
- **PRJ-13** For (c) the page takes a URL and an optional branch. See
  section 13 for clone behaviour.
- **PRJ-14** For (a) the page offers "initialise a git repository".
- **PRJ-15** If the project uses a runtime, tool or service build that is not
  installed, it is downloaded as part of creation, with progress shown. Creation
  must not fail irrecoverably if a download fails: the project is created and
  marked as missing that build, with a retry action.
- **PRJ-16** After creation from (b) or (c), the app offers to run the
  detected install tasks (`composer install`, `<package manager> install`). It
  must not run them without the user's confirmation.
- **PRJ-17** A folder can be registered as a project only once. Registering a
  folder that is inside, or contains, another project's root must be refused
  with an explanation (the shims need an unambiguous folder-to-project mapping).
- **PRJ-18** On Windows, a project must be on a local drive. The app refuses
  network folders and folders of WSL with an explanation.

### 5.3 Presets and auto-detection

- **PRJ-20** A preset only supplies defaults. After creation every setting is
  editable and the preset has no further effect.
- **PRJ-21** Presets:

| Preset | Serving mode | Document root | URL handling | Suggested processes and tasks |
|---|---|---|---|---|
| Laravel | PHP | `public` | Front controller (`index.php`) | `composer install`; if a Vite setup is found: `<pm> install`, `<pm> run dev` |
| Symfony | PHP | `public` | Front controller | `composer install` |
| WordPress | PHP | project root | WordPress permalinks | none |
| Generic PHP | PHP | project root | None (plain files; `index.php` as index) | `composer install` if `composer.json` exists |
| Static | Static | project root | None | none |
| Next.js | Proxy | n/a | n/a | `<pm> install`; `<pm> run dev` as the serving process |
| Nuxt | Proxy | n/a | n/a | same as Next.js |
| Vite app | Proxy | n/a | n/a (WebSocket pass-through for hot reload) | same as Next.js |
| Generic Node | Proxy | n/a | n/a | `<pm> install`; serving command entered by the user (pre-filled from the `dev` or `start` script if present) |

  `<pm>` is the project's package manager.

- **PRJ-22** When an existing or cloned folder is imported, the app must detect
  and pre-fill, read-only and without modifying anything:
  - preset: `artisan` (Laravel), `symfony.lock` or `bin/console` (Symfony),
    `wp-config.php`, `wp-config-sample.php` or `wp-includes/` (WordPress),
    `next`, `nuxt` or `vite` in `package.json` dependencies (`vite` only
    without `composer.json` and PHP files, because a PHP project can use it for
    its assets), otherwise
    `composer.json` or `*.php` in the root (Generic PHP), `package.json`
    (Generic Node), `index.html` (Static);
  - PHP version line: `composer.json` `require.php` and `config.platform.php`,
    `.php-version`, `.tool-versions`. The default line for new projects is
    proposed if it satisfies the constraint and is available on this platform,
    otherwise the newest line that does;
  - Node version line: `.nvmrc`, `.node-version`, `.tool-versions`,
    `package.json` `engines.node`, `volta.node`;
  - package manager: `package.json` `packageManager`, then lockfile
    (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock` or `bun.lockb`,
    `package-lock.json`);
  - PHP extensions required by `composer.json` (`ext-*`), to pre-enable them;
  - git remote and branch, if the folder is a repository.
- **PRJ-23** When nothing can be detected, the app falls back to Generic PHP
  with the default PHP version line.
- **PRJ-24** A "Re-detect" action in project settings runs detection again and
  shows the differences for the user to accept or ignore. Detection never
  runs on its own after creation.

### 5.4 Lifecycle

- **PRJ-30** Project states: **Stopped**, **Starting**, **Running**,
  **Degraded**, **Stopping**. Degraded means the project was started but at
  least one of its parts is not healthy; the UI must say which part and why. For
  a part that does not start again by itself, it offers "Start again".
- **PRJ-31** Starting a project must, in order: check its builds are installed,
  make sure its hostnames are in the hosts file, make sure its certificate
  exists and is current (if HTTPS is on), start the instances of its attached
  services (or connect to ones already running), start its PHP workers (PHP
  mode), start its autostart processes, start its project server, register its
  hostnames with the front router.
- **PRJ-32** A project counts as Running when the project server answers and, in
  Proxy mode, the serving process accepts connections on its port. If the
  serving process does not listen within a timeout (default 60 s, a setting of
  the process), the project becomes Degraded and stays up so the logs can be
  read. On Windows, the app explains a start that needs more than 10 seconds,
  because Windows possibly checks a new program.
- **PRJ-33** Stopping reverses the order and stops service instances that no
  other running project uses and that are not pinned (SVC-13).
- **PRJ-34** A failure in one project must not stop or disturb other projects.
- **PRJ-35** If a port needed by the project is taken by another program, start
  must fail for that part with a message naming the port and, where the OS
  allows it, the program holding it. When the port is free again, the app starts
  the part again.
- **PRJ-36** Each project has an "autostart" flag. Flagged projects start when
  the app starts. An app setting may instead restore whatever was running at
  the last quit.
- **PRJ-37** "Start all" and "Stop all" must exist.

### 5.5 Actions on a project

- **PRJ-40** Start, stop, restart.
- **PRJ-41** Open in browser (primary hostname; a menu lists all hostnames).
- **PRJ-42** Open in external editor (VS Code by default, section 12.4).
- **PRJ-43** Open terminal (section 12.1).
- **PRJ-44** Reveal the project root in the file manager.
- **PRJ-45** Rename (display name only; the ID never changes).
- **PRJ-46** Duplicate settings: create a new project for a different folder,
  starting from this project's settings.
- **PRJ-47** Pin to the top of the project list; search and filter the list by
  name, hostname and state.
- **PRJ-48** If the project root no longer exists, the project is shown as
  "Folder missing" with two actions: locate the moved folder, or remove the
  project.

### 5.6 Removing a project

- **PRJ-50** Removing a project removes it from the app only. It must never
  delete the project root or anything in it.
- **PRJ-51** Removal must stop the project, remove its hostnames from the hosts
  file, delete its certificate, generated configs and logs.
- **PRJ-52** For each database the project owns in a shared instance, and for
  each dedicated instance it owns, the removal dialog must ask: keep, export to
  a file then delete, or delete. The default is keep. Kept databases remain
  visible on the Services screen marked as not attached to any project.

## 6. Runtimes and tools

### 6.1 Runtime manager

- **RT-1** A Runtimes screen must list, for PHP, Node and each tool: the version
  lines available for this platform, which are installed (with the exact build
  and disk size), and which projects use each.
- **RT-2** A project pins a version line: a PHP minor (8.3) or a Node major
  (22). The app keeps one build per installed line. Optionally, a project pins
  an exact build instead, if the catalog still lists it.
- **RT-3** Install, update (to the newest build of the line) and uninstall must
  be available per line. Uninstall must be refused while any project or global
  default uses the line; the message lists those projects.
- **RT-4** Updating a line that running projects use must ask before restarting
  them.
- **RT-5** Downloads must show progress, be cancellable, resume or restart
  cleanly after failure, and be verified against a checksum from the catalog
  before use.
- **RT-6** Everything is installed per user inside the app's data folder. No
  admin rights, no system package manager, no changes to system-wide runtimes.
- **RT-7** The app must work offline with whatever is already installed.
- **RT-8** The app has a global default PHP line and a global default Node line
  (app settings), used for new projects and by the shims outside any project.
- **RT-9** When the catalog lists a newer build for an installed line, the
  Runtimes screen must show "update available". Nothing updates by itself.
- **RT-10** The app installer contains no runtime, tool or service binaries. The
  app downloads a build from the catalog when a project or the user first needs
  it.

### 6.2 PHP

- **PHP-1** Available version lines: 7.0 through the current release on Windows,
  7.2 through the current release on Linux. On macOS, 7.0 through the current
  release. PHP 5 is not offered. The catalog is the source of truth for what is
  installable on each platform.
- **PHP-2** End-of-life lines must be marked as such in the UI.
- **PHP-3** Each project in PHP mode has its own PHP workers. Changing one
  project's PHP settings or restarting its workers must not affect another
  project, including one on the same version line. On macOS and Linux this is
  one PHP-FPM master per running project; on Windows, a pool of `php-cgi`
  processes per project.
- **PHP-4** Per-project settings, as form fields: memory limit, maximum
  execution time, maximum upload size (see WEB-40), maximum input variables,
  display errors, error reporting level, time zone, OPcache on/off, number of
  workers (default 5 on macOS and Linux, 4 on Windows).
- **PHP-5** Per-project "additional php.ini" file, owned by the user, applied
  after the form settings, edited in the config editor (section 7.5). The app
  must never overwrite it.
- **PHP-6** Per-project extension toggles. Each PHP build ships a fixed set of
  extensions: some always on, the rest switchable per project. The set is
  defined by the catalog. Every version and platform has at least: `bcmath`,
  `curl`, `exif`, `gd`, `intl`, `mbstring`, `mysqli`, `opcache`, `openssl`,
  `pdo_mysql`, `pdo_pgsql`, `pdo_sqlite`, `pgsql`, `soap`, `sodium` (7.2 and
  newer), `sqlite3`, `zip`, `redis`, `xdebug`.
- **PHP-7** Xdebug per project: off, or any combination of the modes debug,
  develop, coverage and profile; client port (default 9003); start mode
  (on trigger, or always). The project screen must offer a copyable VS Code
  `launch.json` snippet with the right port and path mappings. The app does not
  write that file (PRJ-5).
- **PHP-8** The PHP command line (`php` in a project terminal or through the
  shim) must use the same version, extensions and ini settings as the project's
  web workers, with CLI-appropriate exceptions (no execution time limit).
- **PHP-9** Changing a PHP setting must apply by restarting only that project's
  workers, and the UI must show when a restart is pending or happening.
- **PHP-10** PHP's `mail()` must be routed to Mailpit when Mailpit is attached
  to the project (SVC-41). Without Mailpit, `mail()` must send nothing and
  return `false`, and the app must say why and offer Mailpit.
- **PHP-11** PHP must trust the local certificate authority so that one local
  project can call another over HTTPS (TLS-21).
- **PHP-12** Per-project custom extensions. The user adds a compiled extension
  file for the project's PHP line and platform. The app loads it for that
  project only, next to the catalog toggles. The app does not compile
  extensions. It keeps a copy of the file, and loads it with the project's PHP
  before it saves the change. If the file does not load, the app shows PHP's
  error and does not add it. The user can turn an extension off and remove it.

### 6.3 Composer

- **CMP-1** Composer is a managed tool available to every project with a PHP
  version line. The app picks a Composer version compatible with the project's
  PHP line automatically (old PHP lines need an older Composer line).
- **CMP-2** `composer` in a project terminal or through the shim must run with
  the project's PHP.
- **CMP-3** Composer's own global config and cache are left at their standard
  per-user locations, so existing auth tokens keep working.

### 6.4 Node

- **NODE-1** Available version lines: every major line the catalog offers for
  the platform. End-of-life lines are marked.
- **NODE-2** A project's Node line applies to its processes, tasks, terminal and
  shims.
- **NODE-3** Node processes started by the app must trust the local certificate
  authority (TLS-20).

### 6.5 Package managers

- **PM-1** Supported: npm (as shipped with the Node build), pnpm, Yarn (classic
  and modern), Bun.
- **PM-2** Each project with a Node line has one selected package manager,
  pre-filled by detection (PRJ-22). Presets and suggested tasks use it.
- **PM-3** pnpm, Yarn and Bun are managed tools with version lines, installed on
  demand like runtimes and listed on the Runtimes screen.
- **PM-4** When `package.json` has a `packageManager` field naming an exact
  version, the app uses the newest build of the same major version. pnpm 10 and
  newer then get the exact version themselves. Yarn uses the release in the
  project (`yarnPath`), if there is one.
- **PM-5** `bun` is available as a command (and so can be used in a process as
  the thing that runs the app), but Bun is not a managed runtime with its own
  serving mode.
- **PM-6** Package manager caches and global config stay at their standard
  per-user locations.

## 7. Web serving

### 7.1 Front router

- **WEB-1** The app runs one front router while at least one project is running
  (or always while the app runs; technical choice). It listens on HTTP port 80
  and HTTPS port 443 by default. The front router is Caddy. On macOS and Linux
  the helper opens the loopback sockets for 80 and 443 and passes them to it; on
  Windows it opens them itself.
- **WEB-2** It listens on loopback only (IPv4 and IPv6).
- **WEB-3** The two ports are app settings. If they are changed from 80/443,
  every URL the app shows or opens must include the port.
- **WEB-4** It routes each request by hostname to the owning project's server,
  passes WebSocket connections through, imposes no request size or time limits
  of its own beyond generous defaults, and forwards the original scheme, host
  and client address so the project sees correct values (for PHP: `HTTPS=on`,
  correct `HTTP_HOST` and `REMOTE_ADDR`).
- **WEB-5** It terminates HTTPS using each project's certificate.
- **WEB-6** Per project, HTTP behaviour is one of: HTTP only; HTTP and HTTPS;
  HTTPS with HTTP redirected to HTTPS (default). The user can change it at any
  time.
- **WEB-7** A request for a hostname that belongs to a stopped project must get
  an app-branded page saying so, with the project name. It has a button that
  starts the project. A different website cannot start it. While the project
  starts, the page says so and then opens the project.
- **WEB-8** A request for a hostname the app does not know must get an
  app-branded "no such project" page.
- **WEB-9** A request for a running project whose server does not answer must
  get an app-branded error page naming the failing part.
- **WEB-10** The front router has no user-editable configuration. It is an
  internal component.

### 7.2 Project server

- **WEB-20** Each project has its own server instance, nginx or Apache, chosen
  per project and changeable later.
- **WEB-21** There is one app-managed version of nginx and one of Apache, both
  installed and updated through the Runtimes screen.
- **WEB-22** The server is installed on demand the first time a project needs
  it.
- **WEB-23** With Apache, `.htaccess` files are honoured by default. `%{HTTPS}`
  and `%{REQUEST_SCHEME}` in a rewrite rule have the scheme of the browser, so a
  file from a production site that redirects to HTTPS works. If the name of the
  project folder has a `?`, a rewrite rule needs a target that starts with `/`,
  for example `/index.php`: Apache reads the rest of a relative target as a query.
  On macOS, PHP does not work with Apache in such a folder (status 403), because
  newer versions of Apache refuse a PHP file with a `?` in its path. nginx works.
- **WEB-24** Switching a project between nginx and Apache keeps all form
  settings (section 7.4). User-owned snippets and manual-mode files are
  specific to one server type; the app keeps them per type and warns that they
  do not carry over.

### 7.3 Config layering and manual editing

- **WEB-30** Layer 1, **generated config**: produced by the app from the form
  settings, rewritten whenever they change, never edited by hand. It must be
  viewable in the config editor, read-only.
- **WEB-31** Layer 2, **custom snippets**: two user-owned files per project and
  server type, included by the generated config: one inside the project's
  server block (virtual host), one at the top level. They are created empty
  with a comment header, edited in the config editor, and never modified by the
  app. With nginx, the top level is the `http` block.
- **WEB-32** Layer 3, **manual mode**: "Take over the config file" copies the
  current generated config to a user-owned file which is then used instead. In
  manual mode the form settings for the server are shown disabled with a banner,
  and "Return to managed config" switches back (the manual file is kept as a
  backup, not deleted).
- **WEB-33** In manual mode the app still owns a small included file containing
  the values it must control (the internal listen address and the PHP worker
  address). The manual file must keep including it; validation must flag a
  manual file that does not.
- **WEB-34** On every save of a user-owned config file, whether from the config
  editor or from an external editor (the app watches the files), the app must
  validate the full configuration with the server's own config test and, if
  valid, reload the project server without dropping the project.
- **WEB-35** If validation fails, the last valid configuration keeps running,
  the project shows a "config error" badge, and the app shows the server's
  error message with file and line, and marks that line in the config editor.
- **WEB-36** A project must not be startable into a broken config silently: if
  the config is invalid at start, the project goes Degraded with the same error
  display.
- **WEB-37** A manual "Validate and reload" action must exist.

### 7.4 Common settings form

- **WEB-40** The following are form settings, valid for both server types:
  - document root (relative to the project root; folder picker);
  - index files;
  - URL handling: none, front controller (`index.php`), WordPress permalinks;
  - maximum upload size: one setting that drives the server's request body
    limit and PHP's `upload_max_filesize` and `post_max_size` together;
  - request timeout (applies to PHP and proxied requests);
  - compression on/off;
  - directory listing on/off (default off);
  - allow cross-origin requests from anywhere on/off (default off);
  - extra response headers (name/value list);
  - redirects (from path, to URL, status code);
  - access log on/off; error log level;
  - Proxy mode: the serving process and its port (PROC-10);
  - extra proxy routes: path prefix to a port, or to a process that serves HTTP
    (for example `/api`), each with WebSocket pass-through.
- **WEB-41** Changing a form setting regenerates the config, validates it and
  reloads the project server automatically.
- **WEB-42** Every form setting must have a "what this does" hint that names the
  directive it produces for the current server type.

### 7.5 Config editor

The app has a built-in text editor for its own config files. It is not an
editor for project source code.

- **EDT-1** Files it opens: the web server custom snippets and manual-mode file
  (WEB-31, WEB-32), the generated web server config (read-only), the
  per-project additional `php.ini` (PHP-5), and service instance config
  overrides (SVC-15).
- **EDT-2** Syntax highlighting for nginx, Apache, ini-style files (PHP, MySQL,
  MariaDB), PostgreSQL and Redis config.
- **EDT-3** Line numbers, find and replace, undo and redo, the usual keyboard
  shortcuts, and an "unsaved changes" marker.
- **EDT-4** Saving triggers validation and reload where the file type supports
  it (WEB-34). Validation errors are shown at the offending line and in a
  message area, with the tool's own wording.
- **EDT-5** "Revert to last valid version" restores the content that was last
  validated successfully.
- **EDT-6** For manual-mode files, a "compare with generated config" view shows
  what differs from what the app would generate now.
- **EDT-7** Every file has "open in external editor" (CLI-30) and "reveal in
  file manager". Editing in an external editor is fully supported.
- **EDT-8** If a file changes on disk while it is open: with no unsaved changes
  the view reloads; with unsaved changes the user chooses between keeping their
  version and loading the one on disk.
- **EDT-9** Leaving a file with unsaved changes asks to save or discard.

## 8. Hostnames

### 8.1 Rules

- **DOM-1** A project has one primary hostname and any number of additional
  hostnames. All are free-form.
- **DOM-2** The app proposes `<slug>.<default TLD>`. The default TLD is an
  app setting, initially `test`.
- **DOM-3** A hostname must be a syntactically valid DNS name and unique across
  all projects.
- **DOM-4** The app must warn, without blocking, when a hostname:
  - ends in `.local` (clashes with network device discovery on macOS and Linux);
  - ends in a TLD that browsers force to HTTPS, such as `.dev` or `.app`
    (the project then needs HTTPS on);
  - looks like a real public domain (the real site becomes unreachable from
    this machine while the entry exists).
- **DOM-5** Wildcard hostnames are not supported; the UI says so where
  hostnames are entered.
- **DOM-6** Changing hostnames on a running project must apply without a manual
  restart: hosts file, certificate, router and project server are updated.

### 8.2 Hosts file

- **DOM-10** The app owns one clearly delimited block in the system hosts file.
  It must never touch anything outside that block.
- **DOM-11** Each hostname gets an IPv4 and an IPv6 loopback entry.
- **DOM-12** By default a project's entries stay in place while the project is
  stopped, so the browser reaches the router's "project stopped" page (WEB-7). A
  per-project switch, "remove hostnames while stopped", removes them at stop and
  adds them at start. The switch defaults to on when a hostname looks like a
  real public domain.
- **DOM-13** Adding or removing hostnames in daily use must not show an admin
  prompt (section 15). On macOS and Linux the helper edits the block; on Windows
  the app edits it after the one-time grant.
- **DOM-14** If the block was changed or removed by something else, the app must
  detect it (at start and when a project starts) and offer to repair it.
- **DOM-15** The app must make name changes effective immediately, flushing the
  OS name cache where needed.
- **DOM-16** Hosts-file management can be turned off globally (app setting) and
  per project. With it off, the app writes no entries for that project, and the
  user must make its hostnames resolve to loopback.

## 9. HTTPS

### 9.1 Local certificate authority

- **TLS-1** The app creates its own certificate authority (CA) the first time
  HTTPS is needed. The CA's private key is stored in app storage, readable only
  by the user, and never leaves the machine.
- **TLS-2** The app installs the CA as trusted in the operating system's trust
  store, and in browsers that keep their own store (Firefox; Chromium-based
  browsers on Linux). Places per platform:
  - macOS: the user's login keychain (one password dialog, no admin rights).
    Firefox reads it too. If the CA is not there, each Firefox profile.
  - Windows: the current user's root store (one confirmation dialog, no admin
    rights).
  - Linux: the system store (`update-ca-certificates` or p11-kit `trust`) and a
    Firefox policy for every profile, in the one admin step; Chrome's NSS
    database and existing Firefox profiles, per user with no admin rights.
- **TLS-3** A System integration view must show where the CA is trusted and
  where it is not, with install and remove actions for each place.
- **TLS-4** Removing the CA from all trust stores must be possible from the app.
- **TLS-5** The CA can be exported (certificate only, never the key) for
  installing on another device.

### 9.2 Project certificates

- **TLS-10** HTTPS is on by default for new projects and can be switched off per
  project.
- **TLS-11** Each project with HTTPS on has one certificate covering all its
  hostnames, issued by the local CA.
- **TLS-12** Certificates are valid for 397 days and are reissued automatically
  when the hostnames change or fewer than 30 days remain.
- **TLS-13** If the CA is not trusted anywhere, enabling HTTPS must still work
  and the UI must explain that browsers will show a warning until the CA is
  trusted.

### 9.3 Trust inside project tooling

- **TLS-20** Processes, tasks and terminals started for a project must have Node
  configured to trust the local CA.
- **TLS-21** A project's PHP (web and CLI) must be configured with a CA bundle
  that contains the public roots plus the local CA.

## 10. Services

### 10.1 Catalog

- **SVC-1** Services: MySQL, MariaDB, PostgreSQL, Redis, Mailpit. "Redis" is
  Valkey on Linux and macOS and a community Redis build on Windows. The UI
  labels it "Redis-compatible".
- **SVC-2** MySQL, MariaDB and PostgreSQL offer several version lines; the
  catalog defines which per platform. Redis and Mailpit offer the current
  version only.
- **SVC-3** Service builds are installed on demand and managed on the Runtimes
  screen under the same rules as runtimes (RT-3 to RT-7).
- **SVC-4** Where a platform has no usable build of a service or line, the UI
  must show it as unavailable on this platform rather than hide it.

### 10.2 Instances

- **SVC-10** A **shared instance** exists per service and version line. It is
  created automatically the first time a project attaches to that line.
- **SVC-11** A **dedicated instance** belongs to exactly one project. A project
  chooses shared or dedicated per attached service; shared is the default. If
  its project is removed and the instance stays, a different project can have
  it.
- **SVC-12** Every instance has its own data folder, port and log. Instances
  listen on loopback only.
- **SVC-13** An instance runs while at least one running project is attached to
  it. An instance can be **pinned** to keep running whenever the app runs. It
  can also be started and stopped by hand from the Services screen.
- **SVC-14** Ports: the first instance of a service gets that service's standard
  port. If it is in use, and for later instances, the instance gets the next
  free port and keeps it. Each instance's port is editable. Port conflicts with
  other programs are reported as in PRJ-35.
- **SVC-15** Each instance, except Mailpit, has a user-owned config override
  file (server settings). The app opens it in its config editor. Changes apply
  on the next instance restart, which the app offers.
- **SVC-16** A Services screen must list every instance with: service, version
  line, shared or dedicated, state, port, attached projects, data size; and the
  actions start, stop, restart, pin, open log, open config, reveal data folder,
  delete.
- **SVC-17** Deleting an instance deletes its data. It must be refused while
  projects are attached, and must require typing the instance name to confirm.
- **SVC-18** Stopping an instance must be a clean shutdown. The app must not
  force-kill a database unless a clean shutdown has timed out (15 s), and must
  say so when it does. The catalog gives the stop command of each service.

### 10.3 Attaching a database to a project

- **SVC-20** Attaching MySQL, MariaDB or PostgreSQL to a project creates, in the
  chosen instance, a database named after the project slug and a user with a
  generated password that has full rights on that database only.
- **SVC-21** A project may own additional databases in the same instance (for
  example one for tests); the same user gets rights on them. A project with PHP
  7.3 or older gets an account with the old login method of MySQL 8.4.
- **SVC-22** Each instance also has an administrator account with a generated
  password, shown on the Services screen.
- **SVC-23** The project screen must show the connection details (host, port,
  database, user, password, socket path where applicable) with copy buttons, and
  ready-made copyable snippets: Laravel-style `.env` lines, a `DATABASE_URL`,
  and WordPress `wp-config.php` defines. The app does not write them anywhere
  (PRJ-5).
- **SVC-24** Detaching asks what to do with the project's databases, with the
  same choices as PRJ-52.

### 10.4 Database operations

- **SVC-30** Per database: import an SQL dump from a file (with a confirmation,
  because the file can replace tables), export to an SQL dump file (optionally
  compressed), drop (with confirmation), create.
- **SVC-31** "Open in database client" launches the user's external client for
  that database through a connection URL or a configurable command.
- **SVC-32** The matching client programs (`mysql`, `mysqldump`, `mariadb`,
  `mariadb-dump`, `psql`, `pg_dump`, `pg_restore`, `redis-cli`) are available in
  the project terminal and connect to the project's instance by default without
  extra flags.
- **SVC-33** Moving a project's databases between instances (shared to
  dedicated, or to another version line) is a guided action that exports from
  the source and imports into the target. The source is left untouched until the
  user deletes it; until then the project can go back to it. If a step fails,
  nothing changes for the project.

### 10.5 Mailpit

- **SVC-40** Mailpit runs as a single app-wide instance. It has no dedicated
  mode and no version choice.
- **SVC-41** Attaching Mailpit to a project routes that project's PHP `mail()`
  to it and shows copyable SMTP settings for frameworks.
- **SVC-42** "Open inbox" opens Mailpit's web interface in the browser.

### 10.6 Redis

- **SVC-50** Attaching shows connection details and copyable snippets. It turns
  on the PHP extension `redis` of a PHP project, unless the user turned it off.
- **SVC-51** A shared Redis instance gives no isolation between
  projects' keys; the UI must say so at attach time and point to the dedicated
  option.

## 11. Processes and tasks

- **PROC-1** A project has a list of commands. Each is either a **process**
  (long-running, supervised) or a **task** (run on demand, expected to exit).
- **PROC-2** Each command has: a name, the command line, a working folder
  (relative to the project root; default is the root), and extra environment
  variables.
- **PROC-3** A process additionally has: start with the project (yes/no), a
  restart policy (never, on failure, always; with increasing delay and a
  maximum number of consecutive retries), and a stop timeout after which it is
  force-stopped.
- **PROC-4** Every command runs with the project's PHP, Composer, Node and
  package manager first on `PATH`, with the project's environment variables and
  with the app-provided variables (PROC-12). If the first program of the command
  line is one of these and is not installed, the command does not start. The app
  says what is missing and offers to install it, also if only a command of the
  project needs it.
- **PROC-5** Each process can be started, stopped and restarted on its own.
- **PROC-6** The app must show each command's state, exit code, uptime and live
  output (standard output and error together, with colour codes rendered).
  Output is also written to rotating log files. After an error, a process that
  starts again keeps the state "Starts again" until it accepts connections or
  has run for 5 seconds. The output gets a line with the time of each automatic
  restart.
- **PROC-7** Stopping a process must stop the whole process tree it started, on
  all platforms. Mechanism: a process group per child on macOS and Linux, a Job
  Object per child on Windows.
- **PROC-8** No process may survive the app. After an app crash, the next start
  must find and stop leftovers before starting anything. The supervisor finds
  them from its state file and by executable path inside the app folder. This
  also applies after logout.
- **PROC-9** A process that exhausts its retries makes the project Degraded and
  raises a notification.
- **PROC-10** A process can be marked "serves HTTP". It then has a port:
  assigned automatically from the app's port range and stable across restarts,
  or fixed by the user. In Proxy mode exactly one such process is the project's
  serving process; others can be targets of extra proxy routes (WEB-40).
- **PROC-11** The assigned port is given to the process as the `PORT`
  environment variable and can be inserted in the command line with a `{port}`
  placeholder, for tools that ignore `PORT`. `{hostname}` inserts the primary
  hostname, for tools that refuse requests for other hostnames. A command that
  only starts a script with Vite, Next.js or Nuxt gets the arguments that it
  needs.
- **PROC-12** App-provided variables, read-only and listed in the UI: `PORT`
  (for HTTP-serving processes), the project's ID, primary hostname and primary
  URL, and the CA variable from TLS-20. Commands also get the proxy variables of
  the system, and the user can replace them.
- **PROC-13** Running a task shows its output live, keeps the last run's output
  and exit code, and can be cancelled. A task can run while the project is
  stopped, and a stop of the project does not cancel it.
- **PROC-14** Project environment variables are a name/value list per project.
  Values can be marked secret, which masks them in the UI. They apply to
  processes, tasks, the project terminal, the shims and the project's PHP
  workers. Programs can still print a secret value, and a hint says so.
- **PROC-15** The app does not read or write the project's `.env` file.
- **PROC-16** A process marked "serves HTTP" can get its own extra hostname
  under the project's certificate, so a dev server (for example Vite) is
  reachable over HTTPS from an HTTPS site. Details:
  [architecture.md](architecture.md) section 11.

## 12. Command-line and editor integration

### 12.1 Project terminal

- **CLI-1** "Open terminal" opens the user's terminal application (app setting,
  auto-detected) at the project root with the same environment as PROC-4, plus
  the database client defaults of SVC-32. The app knows the usual terminals of
  each system and accepts a custom command. On Windows, the Command Prompt can
  start a command of the user (`AutoRun` in the registry). If this command puts
  a different PHP or Node first on `PATH`, the project terminal uses that one.
- **CLI-2** There is no terminal emulator inside the app.

### 12.2 Global shims

- **CLI-10** The app can put a shims folder at the front of the user's `PATH`.
  This is offered at first run, can be switched on and off in settings, and is
  fully removable. Only settings of the user change. On Windows, a program in
  the system `Path` still comes first, and the System screen says so.
- **CLI-11** Shimmed commands, in groups that can be enabled separately:
  - PHP group: `php`, `composer`;
  - Node group: `node`, `npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `bun`, `bunx`;
  - database clients group (off by default): `mysql`, `mysqldump`, `mariadb`,
    `mariadb-dump`, `psql`, `pg_dump`, `pg_restore`, `redis-cli`.
- **CLI-12** A shim determines the project by finding the registered project
  root that contains the current folder, then runs the project's version of the
  command with the project's settings and environment (PHP-8, PROC-14). A
  variable of the project does not replace one that the terminal has already,
  so `APP_ENV=testing php artisan` works. If the project has no PHP or no
  Node, the shim runs the global default version of it.
- **CLI-13** Outside any project, a shim runs the global default version (RT-8).
  "Newest" is the newest installed line. If no line is installed, the shim
  passes through to the next matching command on `PATH`, so a system-wide
  install keeps working. It does the same outside a project for a tool that is
  not installed, such as Composer.
- **CLI-14** Shims must work whether or not the app is running. They read only
  the index file that the app writes.
- **CLI-15** If the needed build is not installed, the shim must fail with a
  clear one-line message naming the missing build and how to install it.
- **CLI-16** A shim must pass arguments, standard streams, signals and the exit
  code through unchanged.
- **CLI-17** Shims must add no noticeable delay (budget in NFR-3).
- **CLI-22** `npm install -g` puts packages in one folder that all Node lines
  use, so a new Node build does not lose them. If the user selected a folder in
  their own npm config, npm uses that one.
- **CLI-18** Files such as `.nvmrc` are not consulted by the shims. Folders that
  are not registered projects always get the global default.
- **CLI-19** The app watches each project's version files (`.nvmrc`,
  `.node-version`, `.tool-versions`, `.php-version`, the PHP constraint in
  `composer.json`, `packageManager` in `package.json`). When one changes, the
  project screen shows the new value and an "Apply" button. The app never
  changes a pin by itself.

### 12.3 `webstack` command

- **CLI-20** A `webstack` command is installed with the shims:
  `list`, `status [project]`, `start|stop|restart <project>`, `open <project>`,
  and `which <command>` (prints which build a shim would run here and why).
  With no project argument, the project containing the current folder is used.
- **CLI-21** Commands that change state need the app running and say so if it is
  not. `list` and `which` work without the app.

### 12.4 External editor (VS Code)

This is the editor used to develop the projects. It is separate from the
built-in config editor (section 7.5).

- **CLI-30** The external editor is an app setting: VS Code by default
  (auto-detected), or any command template taking a path and an optional line
  number. Detected out of the box: VS Code, PhpStorm, Cursor, Zed, Sublime Text,
  VSCodium, Kate. Database clients: TablePlus, DBeaver, DataGrip, Beekeeper
  Studio, Sequel Ace, HeidiSQL, pgAdmin, MySQL Workbench. Git clients: VS Code,
  Fork, GitKraken, Tower (only macOS), Sublime Merge, GitHub Desktop,
  Sourcetree.
- **CLI-31** "Open in external editor" exists for: the project root, every file
  the config editor can open (EDT-7), every log file, and error locations
  (WEB-35).
- **CLI-32** With the shims on `PATH`, VS Code's integrated terminal and tasks
  use the project's versions without further setup. The project screen shows
  the shim paths with copy buttons for editor settings that want an explicit
  PHP executable path.

## 13. Git

- **GIT-1** The app uses the `git` installed on the system. If none is found,
  git features are disabled with an explanation and a link to install it; the
  rest of the app works.
- **GIT-2** Clone at creation: URL, optional branch. Progress and git's own
  output are shown. Authentication uses whatever the user's git already has
  (credential helper, SSH agent). The app never asks for or stores git
  credentials. If git needs an answer from the user, the command fails at once,
  and "Run in terminal" starts it in the user's terminal. This is also valid for
  the actions of GIT-6.
- **GIT-3** If a clone fails, the page stays open with git's error message and
  the exact command, so the user can retry or clone by hand and then import the
  folder.
- **GIT-4** For a project whose root is a git repository, the project list and
  the project screen show: current branch (or detached commit), whether there
  are uncommitted changes, and commits ahead of and behind the upstream.
- **GIT-5** That state refreshes when the app window gains focus, when the
  repository changes on disk, and after any git action in the app. While the
  state shows, it also refreshes every 10 s, for changes of files that Git does
  not know yet.
- **GIT-6** Actions: fetch, pull, push. Each shows git's output and reports
  failure plainly. Pull and push use the user's git configuration; the app adds
  no flags that change their meaning.
- **GIT-7** The remote URL is shown, with "open in browser" for web-hosted
  remotes.
- **GIT-8** "Open in git client" launches a configurable external client
  (default: the external editor, which for VS Code means its Source Control
  view).
- **GIT-9** Not in the app: staging, committing, diffs, switching or creating
  branches, stash, history, conflict resolution.

## 14. Application shell

This section lists what the app shell must have.

### 14.1 Main window

- **APP-1** A project list that is always reachable, showing for each project:
  name, primary hostname, state, serving mode, PHP and Node lines, git branch
  and dirty marker, and quick actions (start/stop, open in browser, open in
  editor).
- **APP-2** A project screen with these areas: overview (state of every part,
  URLs, quick actions, git), processes and tasks, services, logs, and settings
  (web server, PHP, Node, hostnames and HTTPS, environment variables, config
  files).
- **APP-3** Global screens: Runtimes, Services, Settings, and a System
  integration / diagnostics view.
- **APP-4** A keyboard-driven quick switcher to jump to a project or run a
  project action.
- **APP-5** Light and dark themes following the system setting, with a manual
  override.
- **APP-6** English only; all text kept in one place so translations can
  be added.

### 14.2 Tray / menu bar

- **APP-10** A tray (menu bar) icon shows overall state and offers: each project
  with start/stop and open in browser, start all, stop all, open the main
  window, quit. It is a native menu with a submenu for each project. Every tray
  action also exists in the main window, because some desktops have no tray
  (stock GNOME).
- **APP-11** Closing the main window keeps the app running in the tray, and
  projects keep running (setting, on by default). Quitting stops all projects
  and services cleanly, after a confirmation if anything is running. On macOS,
  the Dock icon hides while no window is open.
- **APP-12** Start at login is a setting (off by default). With no tray host,
  the app starts with the main window minimized.
- **APP-13** Only one copy of the app runs per user; launching it again focuses
  the existing window, also when it is minimized.
- **APP-14** If the desktop has no tray host, closing the main window minimizes
  it instead of hiding it. The app shows a one-time note about the AppIndicator
  extension.

### 14.3 First run

- **APP-20** The first start explains and performs these items. The user can
  leave out each item and do it later from System. On Windows the list also has
  the VC++ runtime at the minimum version. The screen shows the data folder, on
  Windows with an ASCII path. Items:
  1. installing the helper (hosts file and ports), section 15. All root
     actions of the platform go in this one admin step;
  2. creating and trusting the local CA;
  3. putting the shims on `PATH`;
  4. choosing the projects folder, default TLD, default web server;
  5. detecting editor, terminal, git and database client;
  6. installing a first PHP line and a first Node line.
- **APP-21** The app must be usable when items are left out, with the affected
  features clearly marked as needing setup.

### 14.4 Settings

- **APP-30** General: start at login, close-to-tray, restore running projects,
  theme.
- **APP-31** Defaults for new projects: projects folder, default TLD, default
  PHP line, default Node line, default package manager, default web server,
  HTTPS on/off.
- **APP-32** Tools: external editor, terminal application, git client, database
  client.
- **APP-33** Network: router ports, port range for automatic assignment.
- **APP-34** System integration: state of the helper, hosts block, CA trust and
  shims, each with install, repair and remove; and "Remove all system changes",
  which undoes everything the app changed outside its own data folder.
- **APP-35** Storage: location and size of the data folder, per-category sizes
  (runtimes, service data, global npm packages, logs, download cache, other),
  free space on the disk, clear download cache.
- **APP-36** About: version, update check, licence of the app, privacy text,
  licences of its libraries and of every installed binary.

### 14.5 Logs, notifications, diagnostics

- **LOG-1** Logs available per project: project server access and error logs,
  PHP error log, PHP worker log, output of each process and task. Per service
  instance: its server log. Global: front router log, app log.
- **LOG-2** The log viewer must: follow new lines live, pause, filter by text,
  filter by level where the format has one, clear the view, open the file in
  the external editor, reveal it in the file manager.
- **LOG-3** A combined per-project view interleaving all of that project's logs
  by time. Lines with no time get the time when they arrive. When the viewer
  opens a file with no times, its lines get the time of the last change of the
  file.
- **LOG-4** Log files rotate by size with a configurable cap, so logs cannot
  fill the disk.
- **LOG-5** Operating system notifications for: a project or process going
  Degraded, a port conflict, a finished or failed download, a certificate that
  could not be renewed. Each kind can be switched off. A problem that starts
  soon after a notification and stays gets its own notification.
- **LOG-6** A diagnostics view ("doctor") checks and shows, each with a fix
  action where one exists: router ports free or held by whom; hosts block
  intact; CA present and trusted per store; shims first on `PATH` in a fresh
  shell; git found; editor and terminal found; helper installed and responding;
  leftover processes.
- **LOG-7** "Export diagnostics" writes a single archive with app log, versions,
  settings without secrets, and the doctor results. It has no project logs and
  no personal paths, and the user sees the content first.

### 14.6 Updates and catalog

- **UPD-1** The app checks for a newer app version on start (setting) and on
  request, and links to the download. It does not update itself.
- **UPD-5** Install formats: macOS arm64 `dmg`, not notarized; the user approves
  it once with "Open Anyway". Windows: per-user installer, no admin. Linux:
  `deb`, `rpm`, `pacman` packages, then AppImage.
- **UPD-2** The catalog is fetched from a remote location and cached. New PHP,
  Node, tool and service builds become installable without an app release.
- **UPD-3** If the catalog cannot be fetched, the cached copy is used and the UI
  shows its age.
- **UPD-4** The app makes network requests only for: the catalog, downloads the
  user started, the update check, and git actions the user started. No
  telemetry. [privacy.md](privacy.md) tells the user about these requests, so
  change it together with this list.

### 14.7 Data

- **DATA-1** All app state lives in one per-user data folder: settings and
  project registry, installed builds, service data, certificates, generated and
  user-owned config files, logs, download cache.
- **DATA-2** Settings are versioned and migrated forward automatically when the
  app is upgraded; a backup of the previous settings is kept at each migration.
  Each settings and project file has a `schema` number.
- **DATA-3** Writes to settings and config files must be atomic, so a crash
  cannot leave a half-written file.
- **DATA-4** The user can choose the data folder at the first start and can move
  it later. The choice at the first start is possible until the folder has a
  project, a build or a database. A move takes all data with it, and a move that
  stops loses no data.

## 15. System integration and privileges

Operations that need admin rights, depending on the platform:

1. editing the hosts file (all platforms);
2. trusting the CA in the system-wide trust store (platform dependent);
3. listening on ports 80 and 443 (platform dependent).

What each platform needs:

| | macOS | Linux | Windows |
|---|---|---|---|
| Hosts file | Helper (root service) | Helper (root service) | One-time grant of write access to the user |
| Ports 80/443 | Helper passes loopback sockets | Helper passes loopback sockets | No admin needed |
| CA trust | User keychain, password dialog, no admin | System store and Firefox policy by the helper | Current user store, confirmation dialog, no admin |
| How the admin step runs | One admin dialog installs the helper | The package installs the helper; the AppImage uses one `pkexec` dialog | One UAC prompt |
| Other admin prompts | None | None | VC++ runtime install or update, if needed |

- **SYS-1** The main app never runs with admin rights.
- **SYS-2** Target experience: one admin prompt during first-run setup, none in
  daily use. Creating a project, changing hostnames, starting and stopping must
  not prompt. All root actions go in one admin step, because Linux desktops ask
  again for each step. Known extra prompts: the VC++ runtime on Windows, and the
  removal of the Windows grant.
- **SYS-3** Whatever privileged component exists must accept only a fixed,
  narrow set of requests (add and remove entries inside the app's hosts block;
  the platform-specific port and trust operations) and must validate every value
  it is given. It must not be usable to write arbitrary files or run arbitrary
  commands. The helper accepts only the installing user. On Linux its CA command
  also adds and removes the Firefox policy, so a CA change needs no new prompt.
- **SYS-4** Every system change is listed in settings with its current state and
  is individually reversible (APP-34).
- **SYS-5** If the user declines admin rights, the app must still work in a
  reduced form: router on high ports, and hostnames limited to ones that
  resolve to loopback without the hosts file (`*.localhost`), with the UI
  explaining the limitation.
- **SYS-6** Uninstalling the app leaves no system changes behind; where
  the platform's uninstall cannot run cleanup, the documentation and the app's
  "Remove all system changes" action cover it. On Windows the hosts-file grant
  stays until uninstall; the uninstaller removes it with one UAC prompt. A
  silent uninstallation on Windows keeps what needs a dialog. If the trust in
  the local CA can stay, the uninstallation deletes the private key of the CA.

The mechanism for each platform is in [architecture.md](architecture.md) section
9.

## 16. Non-functional requirements

- **NFR-1** Idle cost: with no project running the app uses no measurable CPU.
- **NFR-2** Starting a project whose builds are installed and whose services are
  already running takes under 3 seconds to Running on the development machine
  (excluding the project's own serving process start-up).
- **NFR-3** A shim adds at most 30 ms to a command's start time on the
  development machine.
- **NFR-4** No orphans: after quit or crash-and-restart, no process started by
  the app is left running unsupervised (PROC-8).
- **NFR-5** Everything the app starts listens on loopback only.
- **NFR-6** The interface runs with no remote content, strict isolation between
  the interface and the privileged core, and no access to the system except
  through a defined set of operations.
- **NFR-7** Every download is fetched over HTTPS and verified against a
  checksum from the catalog; the catalog itself is fetched over HTTPS from a
  fixed location.
- **NFR-8** Linux builds of the app and of every managed binary run on current
  Arch-based, Debian-based and Fedora-based distributions without distro
  packages, on Wayland and X11. Exception: Node.js needs `libatomic`.
- **NFR-9** A licence inventory is kept for every binary the catalog offers,
  stating whether it is downloaded from its vendor or re-hosted by the project.
- **NFR-10** Destructive actions (deleting data, dropping databases, removing
  system changes) always need explicit confirmation and say exactly what will
  be deleted.
- **NFR-11** Every long operation (download, clone, import, export, start) shows
  progress, can be cancelled where cancelling is safe, and reports failure with
  the underlying tool's message.
