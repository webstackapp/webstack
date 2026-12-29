# Contributing

This guide describes how to propose, make and merge a change. To build and test
the app, see [README.md](README.md#development). The documents in `docs/`
describe how the app works now. A change of the behaviour changes its document
in the same pull request.

## Workflow

1. **Find or open an issue.** Each task has one issue. Say in a comment that you
   want to do it, so that two people do not do the same work. Maintainers assign the
   issue and put it in a milestone.
2. **Make a branch** from `main`, in a fork if you have no write access. Name it
   `<issue-number>-<short-name>`, for example `14-windows-ports`.
3. **Test on your own computer first.**
   [README.md](README.md#build-and-run) has the commands.
4. **Open a pull request** that links the issue with `Closes #N` in the
   description. Keep one issue per pull request when possible. The short checks run
   on Linux. For a pull request from outside, they start after a maintainer
   approves them.
5. **Test on all platforms.** When the pull request is ready to merge, a maintainer
   adds the label `ready`. The tests on Linux, Windows and macOS then run, and their
   result is the check `platforms`. After a new push, remove the label and add it
   again ([docs/ci.md](docs/ci.md)).
6. **Merge.** A maintainer merges when the required checks of the last commit are
   green, with "Squash and merge". It is the only merge method.

Small typo fixes do not need an issue.

## Large changes

Open an issue before you start a large change, a new dependency or a change of a
stored file format. Describe the problem, the solution that you suggest, and the
alternatives. In code and documents, write the reason for a choice that is not
clear from the code. Large design reasons are in
[docs/architecture.md](docs/architecture.md).

## Writing style

Write short and clear text, in the style of ASD-STE100 (Simplified Technical
English): one idea per sentence, active voice, common words.

Use a neutral, impersonal tone in code, comments, documents, issues, pull
requests and commit messages. Do not include personal data or private
details, such as names of people, computers or servers, user names, or home
folder paths. Describe a test system by its operating system, version and
architecture.

### Check for personal information

`scripts/check-public-text.mjs` finds private email addresses, home folder
paths, private project links and private terms. It runs in two places:

- **Before a push**, as a Git hook. `pnpm install` turns it on.
- **In GitHub Actions**, for pull requests, issues and comments
  (`public-text.yml`).

The report gives the location and the rule. It does not show the text. To
correct a commit that is not pushed, use `git commit --amend` or
`git rebase -i`, then push again. Use a GitHub `noreply` address as the Git
email address.

Private terms, such as computer names, are not in the repository. GitHub
Actions reads them from the secret `PRIVATE_TERMS`. The hook reads the
environment variable `PRIVATE_TERMS` or the file `~/.config/private-terms`.
Separate the terms with commas or new lines.

## Rights to contributions

Contributions are published under the [MIT licence](LICENSE) of this repository.
When you open a pull request, you confirm that you have the right to contribute
the work under this licence. You keep the copyright of your contribution.

If your employer can have rights to your work, get its permission first. If a
part comes from a different project, name the source and its licence in the pull
request, and keep its copyright notice.

## Labels

| Label | Use |
|---|---|
| `spike` | Test that answers a technical question |
| `docs` | Documentation change only |
| `owner` | Needs a repository owner (accounts, legal, signing keys) |
| `ready` | Ready to merge. Starts the tests on all platforms |
| `ci:live-catalog` | Also run the tests with the published catalog. They start automatically when a pull request changes code that installs or starts programs |
| `platform:macos`, `platform:windows`, `platform:linux` | Platform-specific work |

## Design constraint

The app does not bundle native binaries. It gets a signed list (the catalog)
and downloads each binary when it is needed
([docs/catalog.md](docs/catalog.md)).
