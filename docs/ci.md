# Continuous integration

| Workflow | Trigger | Does |
|---|---|---|
| `ci.yml` | Each pull request; each commit on `main` | `pnpm lint`, `vue-tsc`, Vitest; `cargo fmt --check`, `clippy`, `cargo test`; check of the RPC types; tests of the scripts. Linux only |
| `integration.yml` | Label `ready` on a pull request to `main`; weekly; manual | Builds the companion and the installers. Tests with a test catalog (section 2), start time of a shim (NFR-3), window tests with Playwright, tests with the published catalog, check of the catalog schema (section 6). Linux, Windows and macOS |
| `public-text.yml` | Pull requests, issues and comments | Check for personal information ([CONTRIBUTING.md](../CONTRIBUTING.md)) |
| `release.yml` | A tag `v*`; manual | Builds the installers and makes a draft release (section 4). Started by hand, it only builds the installers |

All jobs run on GitHub-hosted runners. The tests that need admin dialogs, the
stores of the system or a real desktop are manual:
[release-checklist.md](release-checklist.md).

## 1. When the platform tests run

`integration.yml` runs when a pull request gets the label `ready`, and not on
each push or on a draft. Its last job is the required check `platforms`:

- The check passes only when all jobs of the run passed, or when only documents
  changed.
- A new commit does not have the check, so GitHub does not permit the merge.
  Remove the label and add it again to start a new run. A push cancels the run
  of an older commit.

Only a person with the triage role or a higher role can add a label. The
workflows of a pull request from outside start only after a maintainer approves
them. They have a read-only token and no secrets.

Some tests use the published catalog. They install the real builds in the
packaged app and run projects on each web server, with all services. They write
to each database, move the data folder, and export and delete the databases.
Then `services-real.test.ts` uses the same builds for the accounts, the import
and export, the move to a different version, and the update of a build. These
tests run:

- in the weekly run, and in each run that is started by hand;
- when a ready pull request changes code that installs or starts programs. The
  list of paths is in the job `plan`;
- when a pull request has the label `ci:live-catalog`.

They do not run for other pull requests, because a new catalog must not make an
unrelated pull request fail.

Windows is the slowest platform. To keep its job short, a pull request makes the
Windows installer without compression, and the smoke test on Windows uses the
packaged app. Only the tests of the runtimes and the services use the
development build there, because the packaged app does not accept a test
catalog.

To get installers for a test, start the workflow by hand with the input
`upload`. GitHub deletes them after one day.

## 2. Test catalog

The tests make their own catalog. No catalog file is in the repository.

- `app/tests/helpers/catalog.ts` makes small builds, and serves them and the
  catalog from a local server.
- The program `sign_test_catalog` (an example of the `catalog` crate) signs the
  catalog with a test key.
- Only a debug build of the companion accepts a test catalog. The tests give it
  the address and the key in `WEBSTACK_TEST_CATALOG_URL` and
  `WEBSTACK_TEST_CATALOG_KEY`.
- `cargo test` builds these programs. Without them, the tests that need a test
  catalog are skipped.

The tests with real builds use the published catalog (section 1).

## 3. Build details

- Linux: `scripts/build-companion.mjs` links the companion with the oldest
  supported glibc (2.35), whatever the distribution of the
  build computer. `scripts/linux-sysroot.mjs` downloads the files of that glibc
  from Ubuntu 22.04 packages with a fixed SHA-256. `scripts/check-glibc.mjs`
  fails if a file in the packaged app needs a newer glibc, and starts the
  companion with the oldest one.
- macOS: target `aarch64-apple-darwin`, minimum system 15.0, ad-hoc signed.
- Windows: `windows-2025` runner, target `x86_64-pc-windows-msvc`, static
  CRT for the companion, so the shim needs no VC++ runtime.
- Cargo and pnpm caches use `actions/cache`. Actions are pinned to a commit SHA,
  as in the binaries repository. Dependabot updates the pins each month.

## 4. Release

1. Set the version in `app/package.json` and `Cargo.toml` in a pull request.
2. Start `release.yml` by hand on the release commit. It builds the installers in
   the same way, without a tag and without a release. GitHub deletes them after
   one day. Do the tests of [release-checklist.md](release-checklist.md) with
   them.
3. Push the tag `v<version>`. `release.yml` stops if the tag and the version are
   different. It builds without a cache.
4. Approve the job `release`. It makes a draft release with the installers, the
   file `SHA256SUMS`, and an attestation that names the commit and the workflow
   of each file.
5. Download the installers of the draft, and do the first rows of the checklist
   again with them. Then publish the draft.
6. The next daily run of the pipeline in the binaries repository writes the
   version to the catalog, and then the app tells its users. To do this
   immediately, start `pipeline.yml` there by hand.

To check an installer:
`gh attestation verify <file> --repo webstackapp/webstack`.

## 5. Files of released versions

`app/tests/data-folders/<version>/` has the settings files of a data folder that
each released version made: settings, projects, services and the records of the
builds. `earlier-versions.test.ts` opens each folder with the new code, so a
change that cannot read old files does not pass. Never change these files.

After each release, do this one time:

1. Start the released version with a new data folder. Make projects of each
   type, with services, variables and commands.
2. Quit the app, and run `scripts/save-data-folder.mjs` with the data folder and
   the version. The script replaces passwords, values of variables and paths of
   the user.
3. Read the new files, then commit them.

The folder `0.0.0` is from a build before the first release.

## 6. Copy of the catalog schema

`schema/catalog-v1.schema.json` is a copy of the file in the binaries
repository. Do not edit the copy: change the file in the binaries repository
first, then copy it.

- A test of the `catalog` crate fails when the schema and the Rust types do not
  have the same fields.
- `integration.yml` compares the copy with the file on `main` of the binaries
  repository. It does this in the weekly run, in each manual run, and when a
  ready pull request changes `schema/` or the code that reads the catalog. So a
  change in the binaries repository does not make an unrelated pull request
  fail.
