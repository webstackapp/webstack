# Webstack

Webstack is a desktop app for macOS, Windows and Linux that makes and runs local
web projects with PHP and Node.js.

For each project, the app:

- installs and uses the correct versions of PHP and Node.js;
- serves the project through nginx or Apache on its own local hostname, with
  HTTPS if you want it;
- runs databases, caches and a mail catcher;
- shows the state of the Git repository.

## Status

The installers are on the
[releases page](https://github.com/webstackapp/webstack/releases). The issues and
milestones of this repository track the work.

## How it gets its programs

The installer does not contain PHP, Node.js or the services. The app downloads
them from a signed catalog when a project needs them. The repository
[webstack-binaries](https://github.com/webstackapp/webstack-binaries) makes the
builds and publishes the catalog.

The installers have no paid signature. The macOS dmg is ad-hoc signed. On Windows,
Smart App Control can block the app or a part of it:
[docs/windows-install.md](docs/windows-install.md).

## Documentation

For users:

| Document | Contents |
|---|---|
| [windows-install.md](docs/windows-install.md) | What Windows shows when you install the app |
| [php-extensions.md](docs/php-extensions.md) | How to add your own PHP extension to a project |
| [privacy.md](docs/privacy.md) | Network connections of the app, and the data that servers get |


For contributors:

| Document | Contents |
|---|---|
| [functional-spec.md](docs/functional-spec.md) | What the app does, requirement by requirement |
| [architecture.md](docs/architecture.md) | How the app is built, and why |
| [catalog.md](docs/catalog.md) | Format of the signed catalog |
| [signing.md](docs/signing.md) | Keys of the catalog, and how to check a signature |
| [builds.md](https://github.com/webstackapp/webstack-binaries/blob/main/docs/builds.md) | How the binaries repository makes its builds |
| [licences.md](https://github.com/webstackapp/webstack-binaries/blob/main/docs/licences.md) | Licence rules for the packaged programs |
| [ci.md](docs/ci.md) | Tests that run on GitHub |
| [release-checklist.md](docs/release-checklist.md) | Manual tests before a release |

## Development

### Requirements

- Node 24 (see `.node-version`) or Node 22.12 or later, and pnpm 10
  (`corepack enable`)
- Rust (the version in `rust-toolchain.toml`; `rustup` installs it)
- On Linux, to make rpm and pacman packages: `rpmbuild` and `bsdtar`

### Build and run

```sh
pnpm install
pnpm companion:build   # builds the Rust companion into app/resources/bin
pnpm dev               # starts the app with live reload
```

Other commands (run from the repository root):

| Command | Description |
|---|---|
| `pnpm build` | Builds the companion and the app into `app/out/` |
| `pnpm dist` | Builds the installers for this system into `app/dist/` (dmg, NSIS, or AppImage, deb, rpm, pacman) |
| `pnpm lint`, `pnpm typecheck` | ESLint, `tsc` and `vue-tsc` |
| `pnpm test` | Vitest unit tests (run `cargo test` first; without its programs, the tests with the real companion are skipped) |
| `pnpm test:e2e` | Playwright tests of the built app (run `cargo test` and `pnpm build` first; on Linux without a display use `xvfb-run`) |
| `cargo test` | Rust tests. It also writes the RPC types to `app/src/shared/rpc/`; commit them |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and the conventions.
[AGENTS.md](AGENTS.md) is a short guide for coding agents.

## Licence

Webstack has the [MIT licence](LICENSE). It does not cover the programs that the
app downloads, or the name and the icon of Webstack. [NOTICE](NOTICE) has the
details.
