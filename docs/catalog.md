# Catalog format

The app bundles no native programs. It reads a remote list, the **catalog**, and
downloads each build when it is needed. This document defines the format. The
builds and the catalog come from the repository `webstackapp/webstack-binaries`:
[builds.md](https://github.com/webstackapp/webstack-binaries/blob/main/docs/builds.md).

## 1. Files and location

- The catalog is JSON, UTF-8. One file for each platform:
  `catalog-darwin-arm64.json`, `catalog-linux-x64.json`,
  `catalog-windows-x64.json`. The app reads only the file for its platform.
- Each file has a detached post-quantum SLH-DSA-SHA2-128s signature next to it,
  in minisign 2 format: `catalog-<platform>.json.minisig2`.
- The files are at one fixed HTTPS location (NFR-7), the GitHub Pages site of
  the binaries repository. The app has the URL and the public keys built in.
- The app caches the last valid catalog and its signature (UPD-3).

## 2. What the app checks

When the app gets a catalog, it does these checks in this sequence. If one
check fails, the app keeps the cached catalog and tells the user why.

1. The signature is valid for one of the built-in public keys, and that key is
   not in the stored list of revoked key IDs. After the checks pass, the app
   adds the catalog's `revoked_keys` to the stored list.
2. `schema` is a version that the app knows. If the schema is newer, the app
   says "update the app to see new builds" and keeps the cached catalog.
3. `platform` agrees with the platform of the app.
4. `sequence` is equal to or more than the cached `sequence`. This stops a
   replay of an old catalog.
5. `expires` is in the future. If it is not, the app shows a warning. Builds
   that are installed continue to work. New downloads need the user to confirm.

## 3. Top level

```json
{
  "schema": 1,
  "platform": "darwin-arm64",
  "sequence": 412,
  "generated": "2026-12-13T04:10:00Z",
  "expires": "2027-01-12T04:10:00Z",
  "min_app": "0.1.0",
  "app": { "version": "0.3.0", "page": "https://github.com/<owner>/<repository>/releases/tag/v0.3.0" },
  "packages": [ ... ],
  "sysdeps": [ ... ]
}
```

| Field | Meaning |
|---|---|
| `schema` | Format version. A change that old apps cannot read increases it. |
| `platform` | `darwin-arm64`, `linux-x64` or `windows-x64`. |
| `sequence` | Integer. The job increases it by 1 at each publish. |
| `generated`, `expires` | UTC times. `expires` = `generated` + 30 days. |
| `revoked_keys` | Optional. List of minisign key IDs (hex) that the app must not accept again. A revocation of the online key is signed with the backup key. |
| `min_app` | Lowest app version that can use this catalog. |
| `app` | Newest app release: `version` and release `page`. The update check (UPD-1) reads it. |
| `packages` | Runtimes, tools and services (section 4). |
| `sysdeps` | System dependencies outside the app folder (section 7). |

## 4. Package, line, build

A **package** is one product (PHP, Node, MySQL). A **line** is what a project
pins (PHP 8.3, Node 22). A **build** is one exact version of a line.

```json
{
  "id": "php",
  "kind": "runtime",
  "name": "PHP",
  "licence": "PHP-3.01",
  "hosting": "rehosted",
  "lines": [
    {
      "line": "8.3",
      "eol": "2027-12-31",
      "status": "active",
      "builds": [
        {
          "version": "8.3.37",
          "revision": 2,
          "date": "2026-12-12",
          "requires": [],
          "artifacts": [ ... ],
          "extensions": [ ... ],
          "layout": { ... },
          "source": { ... }
        }
      ]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `kind` | `runtime` (PHP, Node), `tool` (Composer, pnpm, Yarn, Bun), `service` (MySQL, MariaDB, PostgreSQL, Valkey/Redis, Mailpit), `server` (Caddy, nginx, Apache). |
| `licence` | SPDX identifier. Feeds the licence inventory (NFR-9, [licences.md](https://github.com/webstackapp/webstack-binaries/blob/main/docs/licences.md)). |
| `hosting` | `vendor` (the URL is the vendor's) or `rehosted` (the URL is ours). GPL software is `vendor`. |
| `line.status` | `active`, `security`, `eol` (PHP-2), or `unavailable` with a `reason` (SVC-4). |
| `version` | Upstream version, unchanged. |
| `revision` | Our build number for the same upstream version. It starts at 1. A new revision means that the same PHP version was packaged again, for example with updated bundled libraries. |
| `licences`, `notices` | SPDX ids of all parts, and the place of the licence texts. |
| `requires` | System dependencies (section 7) that must be present before the build can run. Each entry is `{ "id": "vcredist-x64", "min_version": "14.50" }`. `min_version` is optional; if it is not there, the `min_file_version` of the sysdep applies. |
| `layout` | Paths inside the unpacked folder that the app needs (section 6). |
| `source` | Where the job got the inputs (section 8). |

The newest build of a line is the first in `builds`. "Update available"
(RT-9) means that the first build is newer than the installed one, by
`version` and then by `revision`.

## 5. Artifacts

An artifact is one file to download. Most builds have one artifact. A build can
have more, for example the official Windows PHP zip plus separate extension
files.

```json
{
  "role": "main",
  "url": "https://github.com/<owner>/webstack-binaries/releases/download/php-8.3.37-2/php-8.3.37-2-darwin-arm64.tar.zst",
  "mirrors": [],
  "size": 31877120,
  "unpacked_size": 64012288,
  "sha256": "9f2c...e1",
  "format": "tar.zst",
  "strip": 1,
  "target": "."
}
```

| Field | Meaning |
|---|---|
| `role` | `main`, `extension`, `addon`. |
| `url`, `mirrors` | HTTPS only. The app tries `url` first, then each mirror. |
| `size`, `sha256` | Of the downloaded file. Always present, also when the vendor gives no hash. The job computes it. |
| `unpacked_size` | For the disk space check and the Runtimes screen (RT-1). |
| `format` | `tar.zst`, `tar.xz`, `tar.gz`, `zip`, or `file` for one file that is not an archive (Composer). The companion binary unpacks all archives. The app does not use OS tools to unpack. The app ignores a build with a format that it does not know. |
| `strip` | Number of top path parts to remove when unpacking. |
| `target` | Folder inside the build folder to unpack into. For `file`, the path of the file. |
| `exclude` | Optional. Files and folders that the companion does not unpack, as paths after `strip`. `*` stands for all characters, also `/`. `unpacked_size` does not count them. |
| `relocate` | Optional. Files that contain a build-time install path. See below. |

An archive can contain relative symlinks. The companion unpacks a symlink only
if its target stays inside the build folder. It refuses absolute symlinks. A
hard link becomes a copy, and only of a file that came before it in the same
archive.

**`relocate`**. conda-forge builds (Linux nginx, Valkey) contain a long
placeholder path. The job copies the list from each conda package
(`info/paths.json`) into the artifact record, so that the list is signed with
the catalog:

```json
"relocate": [
  { "path": "bin/pg_config", "mode": "text",
    "placeholder": "/home/conda/feedstock_root/build_artifacts/postgresql_1765_placehold_pl..." },
  { "path": "lib/libpq.so.5.18", "mode": "binary",
    "placeholder": "/home/conda/feedstock_root/build_artifacts/postgresql_1765_placehold_pl..." }
]
```

- `path`: relative to the build folder. The companion refuses a path outside
  the build folder.
- `mode: text`: the companion replaces each placeholder with the build folder
  path.
- `mode: binary`: the companion replaces the placeholder inside each C string
  and fills the rest of the string with NUL bytes. The build folder path must
  be shorter than the placeholder (255 characters). If it is not, the install
  stops with a message that names the path length.
- The replacement runs in the temporary folder, before the rename into place.
- Builds that are not from conda-forge have no `relocate` list.

The app downloads to a temporary file, checks `size` and `sha256`, and only
then unpacks (RT-5). It unpacks to a temporary folder and renames it into
place, so that a stopped unpack leaves no half build.

## 6. Extensions and layout

```json
"extensions": [
  { "name": "opcache", "type": "zend", "file": "lib/php/ext/opcache.so", "default": true },
  { "name": "xdebug", "type": "zend", "file": "lib/php/ext/xdebug.so", "default": false },
  { "name": "intl", "type": "builtin" }
],
"layout": {
  "bin": "bin",
  "php": "bin/php",
  "fpm": "sbin/php-fpm",
  "cgi": null,
  "ext_dir": "lib/php/ext",
  "cafile": "share/cacert.pem",
  "openssl_conf": "share/openssl.cnf"
}
```

- `type`: `builtin` (always on, no switch), `php` (`extension=`), `zend`
  (`zend_extension=`).
- `default`: on for a new project. The preset and `composer.json` can change it.
  Shared extensions that the upstream package turns on in a post-install step
  (for example `intl` in Homebrew) have `default: true`. The companion writes
  the `extension=`/`zend_extension=` lines only from this list.
- `cafile`: CA bundle in the build. The companion sets `openssl.cafile` and
  `curl.cainfo` to it, because a compiled-in CA path can point outside the
  build. `null` when the platform store is used.
- `openssl_conf`: the app gives this file to PHP in `OPENSSL_CONF`. Without it,
  `openssl_pkey_new` fails, because the default path of the build does not exist
  on the computer of the user.
- `certutil`: the NSS tool, in the package `certutil` (kind `tool`, macOS and
  Linux). It adds the local CA to Chrome and Firefox.
- `node`: the Node program. npm is in the same folder.
- `commands`: the commands of a tool (Composer, pnpm, Yarn, Bun). Each entry has
  a `name` and a `file`, and optionally `with` (`php` or `node`, the program
  that runs the file) and `args` (arguments before those of the user). Example:
  `{ "name": "pnpx", "file": "pnpm", "args": ["dlx"] }`. A new major version of
  a tool then needs no change in the app.
- The list is per build, because it differs per platform.
- On Windows, `fpm` is `null` and `cgi` is `php-cgi.exe`.
- Apache: `server` is the program and `modules` the folder with the `mod_*.so`
  files. The folder must have each module that the generated config loads, also
  `mod_ssl`.
- Services: `server` is the program, `client` the command line client and
  `share` the folder with messages and character sets. `dump` and `restore` are
  the backup programs. `init` is the program that makes a new data folder
  (PostgreSQL). `init_sql` has the SQL files for `mariadbd --bootstrap`, in this
  order (MariaDB). MySQL makes the folder with `mysqld --initialize-insecure`.
- Custom extensions that the user supplies are not in the catalog.

**Service layout and stop command**. A build with `kind: service` or `kind:
server` has a `stop` record in `layout`. Example, MySQL on Windows:

```json
"layout": {
  "bin": "bin",
  "server": "bin/mysqld.exe",
  "stop": {
    "method": "command",
    "command": ["bin/mysqladmin.exe", "--host=127.0.0.1", "--port={port}", "--user=root", "shutdown"],
    "timeout_s": 15
  }
}
```

| `method` | Does | Used for |
|---|---|---|
| `command` | Runs `command` from the build folder. | PostgreSQL `pg_ctl stop -m fast`. On Windows also MySQL `mysqladmin shutdown`, MariaDB `mariadb-admin shutdown` and Redis `redis-cli shutdown save` |
| `signal` | Sends SIGTERM to the main process (macOS, Linux). | Apache, nginx, PHP-FPM, Caddy, MySQL, MariaDB, Valkey, Mailpit |
| `event` | Sets the named event `ap{pid}_shutdown` (Windows). | Apache on Windows |
| `terminate` | Ends the process. | `php-cgi` and Mailpit on Windows |

- The app fills in `{port}`, `{data}` (the data folder), `{user}` (the
  administrator account) and `{pid}`. Passwords go in an environment variable
  (for example `MYSQL_PWD`, `PGPASSWORD`), never on the command line.
- After `timeout_s` (default 15), the companion kills the Job Object or process
  group and tells the user (SVC-18).
- The job `test` step runs the stop command of each service build.

## 7. System dependencies

A system dependency is outside the app folder. The app finds it and offers to
install it. It does not install it without the user.

```json
{
  "id": "vcredist-x64",
  "name": "Microsoft Visual C++ 2015-2022 Redistributable (x64)",
  "check": {
    "files": ["%SystemRoot%\\System32\\vcruntime140.dll",
              "%SystemRoot%\\System32\\vcruntime140_1.dll",
              "%SystemRoot%\\System32\\msvcp140.dll"],
    "min_file_version": "14.44"
  },
  "install": {
    "url": "https://aka.ms/vc14/vc_redist.x64.exe",
    "verify": { "authenticode_subject": "Microsoft Corporation" },
    "args": ["/install", "/passive", "/norestart"]
  }
}
```

The installed version is the lowest version of the `files`. A path can start
with `%SystemRoot%`; other variables are not possible. The app always starts
the installer with admin rights.

`min_file_version` is the lowest version that the app accepts for any build. A
build can ask for a higher version in its `requires` entry (section 4). Example:
Apache Lounge VS18 builds need a newer runtime than PHP. Before a download, the
app takes the highest `min_version` of the installed builds and of the build to
install. If the installed runtime is older, the app offers "Update" with the
same install record. The version numbers in the examples are placeholders; the
job takes them from each vendor's notes.

Microsoft changes the file behind this URL without notice, so a fixed SHA256
would break the install. The app checks the Microsoft Authenticode signature
instead. This is the only kind of download with no SHA256 in the catalog.

## 8. Source record

Each build records its inputs, for audit and for licence duties.

```json
"source": {
  "upstream": "ppa:ondrej/php jammy",
  "lock": "locks/linux-x64/php-8.3.json",
  "lock_sha256": "4be1...",
  "sources_url": "https://github.com/<owner>/webstack-binaries/releases/download/php-8.3.37-2/sources-php-8.3.37-2-linux-x64.tar"
}
```

The lock file is in the binaries repository. It lists every input file (for
Linux: each `.deb` with name, version, SHA256; for macOS: each bottle with
SHA256; for Windows: the official zip and each extension DLL).

## 9. Per-platform sources

| Platform | PHP source | Artifact | Hosting |
|---|---|---|---|
| macOS | Homebrew bottles from Shivam Mathur's taps plus Homebrew core dependencies, paths rewritten to `@loader_path`, ad hoc signed | One `tar.zst` per build: PHP, its libraries, PHP-FPM, add-on extensions (Xdebug, redis, igbinary) | Rehosted (rolling upstream) |
| Linux | Ondřej Surý's `.deb` packages plus Ubuntu 22.04 libraries, `RUNPATH` set to `$ORIGIN` | One `tar.zst` per build: PHP, all libraries except glibc, PHP-FPM, every extension as a file | Rehosted (rolling upstream) |
| Windows | Official windows.php.net NTS x64 zip; Xdebug from xdebug.org; redis and igbinary from PECL; CA bundle from curl.se | Official zip unchanged as `main`; the extensions and the CA bundle in one zip as `addon` | Rehosted mirror |

The Linux row is valid until 2027. Then the Linux PHP and service builds move to
Surý's Debian 12 builds and the Debian 12 libraries.

Other packages follow the same model. Vendor builds (Node, Caddy, Mailpit,
MySQL, MariaDB, pnpm, Bun) are `hosting: vendor` with a SHA256 of the catalog.

Service and server sources:

| Package | macOS | Linux | Windows |
|---|---|---|---|
| nginx | Homebrew bottle | conda-forge, `relocate` | nginx.org zip |
| Apache httpd | Homebrew bottle | Debian/Ubuntu package | Apache Lounge zip |
| PostgreSQL | Homebrew bottle | Package of apt.postgresql.org | EDB zip |
| MySQL | Vendor tarball | Vendor tarball, and an archive with libraries | Vendor zip |
| MariaDB | Homebrew bottle (no vendor build) | Package of mariadb.org | Vendor zip |
| Valkey / Redis | Homebrew bottle | conda-forge, `relocate` | Community Redis (redis-windows, msys2) |

pkgx is not a source. The job compiles no package.
