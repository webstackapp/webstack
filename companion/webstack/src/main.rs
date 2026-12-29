//! Webstack companion. One executable for all roles (architecture.md 1).
//!
//! The role comes from the executable name (shims: `php`, `node`, ...) or
//! from the first argument:
//!
//! | Command | Role |
//! |---|---|
//! | `webstack supervise [--data <dir>]` | Supervisor, child of the core, JSON-RPC on stdio (architecture.md 4, 6) |
//! | `webstack guard --fd <n> [--signal <s>] -- <prog> <args>` | macOS guard per child |
//! | `webstack limited <prog> <args>` | Starts a program without administrator rights on Windows |
//! | `webstack block-mail <mark> <log> [...]` | Mail program of PHP that refuses each mail |
//! | `webstack helper serve/install/uninstall [--uid <n>]` | Root helper on macOS and Linux (architecture.md 9) |
//! | `webstack data-folder` | Uninstaller on Windows: writes the path of the data folder |
//! | `webstack data-folder <dir>` | Makes the data folder on Windows, or corrects its rights |
//! | `webstack clean-up [--silent]` | Uninstaller on Windows: removes the changes to the system. Linux: deletes the key of the CA |
//! | `webstack clean-up --dialogs` | Uninstaller on Windows: says which changes show a dialog |
//! | `webstack delete-data <dir>` | Uninstaller on Windows: deletes the data folder. The app: deletes the old one after a move |
//! | `webstack move-data <from> <to>` | Copies the data folder to its new place |
//! | `webstack move-data --clear <to>` | Deletes this copy again |
//! | `webstack <start/stop/restart/...>` | User command, talks to the core socket |
//! | `php`, `node`, `composer`, ... | Shim (architecture.md 7) |
//!
//! The help shows only the user commands. The app starts the other roles.

mod block_mail;
mod move_data;
mod uninstall;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use webstack_catalog::methods::CatalogMethods;

#[derive(Debug, PartialEq)]
enum Role {
    Version,
    Help,
    Supervise { data: Option<PathBuf> },
    Guard(Vec<OsString>),
    Limited(Vec<OsString>),
    BlockMail { mark: PathBuf, log: PathBuf },
    Helper(Vec<OsString>),
    DataFolder(PathBuf),
    ShowDataFolder,
    CleanUp { silent: bool },
    Dialogs,
    DeleteData(PathBuf),
    MoveData { from: PathBuf, to: PathBuf },
    ClearMove(PathBuf),
    Cli(Vec<OsString>),
    Shim { name: String },
    Usage(String),
}

fn role(argv0: &Path, args: &[OsString]) -> Role {
    let name = argv0
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("webstack")
        .to_ascii_lowercase();
    let first = args.first().and_then(|a| a.to_str());
    if webstack_helper::PROGRAM_NAMES.contains(&name.as_str()) {
        return match first {
            Some("--version") => Role::Version,
            _ => Role::Helper(args.to_vec()),
        };
    }
    if name != "webstack" {
        return Role::Shim { name };
    }
    match first {
        None | Some("-h") | Some("--help") | Some("help") => Role::Help,
        Some("-V") | Some("--version") => Role::Version,
        Some("supervise") => {
            let mut data = None;
            let mut it = args[1..].iter();
            while let Some(a) = it.next() {
                match a.to_str() {
                    Some("--data") => match it.next() {
                        Some(d) => data = Some(PathBuf::from(d)),
                        None => return Role::Usage("--data needs a folder".into()),
                    },
                    _ => return Role::Usage(format!("unknown argument: {}", a.to_string_lossy())),
                }
            }
            Role::Supervise { data }
        }
        Some("guard") => Role::Guard(args[1..].to_vec()),
        Some("limited") => Role::Limited(args[1..].to_vec()),
        Some("block-mail") => match &args[1..] {
            // PHP adds more arguments.
            [mark, log, ..] => Role::BlockMail {
                mark: mark.into(),
                log: log.into(),
            },
            _ => Role::Usage("block-mail needs two files".into()),
        },
        Some("helper") => Role::Helper(args[1..].to_vec()),
        Some("data-folder") => match &args[1..] {
            [] => Role::ShowDataFolder,
            [dir] => Role::DataFolder(dir.into()),
            _ => Role::Usage("data-folder takes only one folder".into()),
        },
        Some("clean-up") => match &args[1..] {
            [] => Role::CleanUp { silent: false },
            [flag] if flag == "--silent" => Role::CleanUp { silent: true },
            [flag] if flag == "--dialogs" => Role::Dialogs,
            _ => Role::Usage("clean-up takes only --silent or --dialogs".into()),
        },
        Some("delete-data") => match &args[1..] {
            [dir] => Role::DeleteData(dir.into()),
            _ => Role::Usage("delete-data needs one folder".into()),
        },
        Some("move-data") => match &args[1..] {
            [flag, to] if flag == "--clear" => Role::ClearMove(to.into()),
            [from, to] => Role::MoveData {
                from: from.into(),
                to: to.into(),
            },
            _ => Role::Usage("move-data needs two folders".into()),
        },
        Some(_) => Role::Cli(args.to_vec()),
    }
}

fn main() -> ExitCode {
    let mut all = std::env::args_os();
    let argv0 = PathBuf::from(all.next().unwrap_or_else(|| "webstack".into()));
    // On Windows, the caller can put any text there. The file has the name.
    #[cfg(windows)]
    let argv0 = std::env::current_exe().unwrap_or(argv0);
    let args: Vec<OsString> = all.collect();
    match role(&argv0, &args) {
        Role::Version => {
            println!("webstack {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Role::Help => {
            print!("{}", webstack_cli::HELP);
            ExitCode::SUCCESS
        }
        Role::Usage(msg) => {
            eprintln!("webstack: {msg}\n\n{}", webstack_cli::HELP);
            ExitCode::from(2)
        }
        Role::Supervise { data } => {
            let catalog = match CatalogMethods::new() {
                Ok(c) => Arc::new(c),
                Err(e) => {
                    eprintln!("webstack: {e}");
                    return ExitCode::FAILURE;
                }
            };
            let code = webstack_supervisor::run(webstack_supervisor::Options {
                data,
                methods: vec![
                    catalog,
                    Arc::new(webstack_helper::HelperMethods::default()),
                    Arc::new(webstack_path::PathMethods::default()),
                    Arc::new(webstack_cli::CliMethods::default()),
                    Arc::new(webstack_certs::Certs::new(system_store())),
                ],
            });
            ExitCode::from(code as u8)
        }
        Role::Guard(args) => match webstack_supervisor::guard::run(&args) {
            Ok(code) => ExitCode::from(code),
            Err(msg) => {
                eprintln!("webstack: {msg}");
                ExitCode::from(2)
            }
        },
        Role::Limited(args) => limited(&args),
        Role::BlockMail { mark, log } => {
            block_mail::refuse(&mark, &log);
            // PHP before 8.5 knows no other error on Windows.
            #[cfg(windows)]
            std::process::exit(-1);
            #[cfg(not(windows))]
            ExitCode::FAILURE
        }
        Role::Helper(args) => ExitCode::from(webstack_helper::run(&args)),
        Role::DataFolder(dir) => data_folder(&dir),
        Role::ShowDataFolder => match webstack_cli::app_folder() {
            // The installer reads this, and cannot remove the end of a line.
            Some(dir) => {
                print!("{}", dir.display());
                ExitCode::SUCCESS
            }
            None => ExitCode::FAILURE,
        },
        Role::CleanUp { silent } => clean_up(silent),
        Role::Dialogs => dialogs(),
        Role::DeleteData(dir) => ExitCode::from(u8::from(!uninstall::delete_data(&dir))),
        Role::MoveData { from, to } => ExitCode::from(move_data::run(&from, &to)),
        Role::ClearMove(to) => ExitCode::from(move_data::run_clear(&to)),
        Role::Shim { name } => {
            // An exit code on Windows has 32 bits, which `ExitCode` cannot hold.
            std::process::exit(webstack_shim::run(&name, &args))
        }
        Role::Cli(args) => ExitCode::from(webstack_cli::run(&args) as u8),
    }
}

/// The core runs this before it writes the first file. It shows the text of
/// an error to the user.
#[cfg(windows)]
fn data_folder(dir: &Path) -> ExitCode {
    match webstack_supervisor::access::data_folder(dir) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(windows))]
fn data_folder(_dir: &Path) -> ExitCode {
    only_windows()
}

/// An exit code on Windows has 32 bits, which `ExitCode` cannot hold.
#[cfg(windows)]
fn limited(args: &[OsString]) -> ExitCode {
    match webstack_supervisor::limited::run(args) {
        Ok(code) => std::process::exit(code as i32),
        Err(e) => {
            eprintln!("webstack: cannot start the program with fewer rights: {e}");
            ExitCode::from(127)
        }
    }
}

#[cfg(not(windows))]
fn limited(_args: &[OsString]) -> ExitCode {
    only_windows()
}

#[cfg(windows)]
fn clean_up(silent: bool) -> ExitCode {
    ExitCode::from(uninstall::clean_up(silent))
}

#[cfg(target_os = "linux")]
fn clean_up(_silent: bool) -> ExitCode {
    ExitCode::from(u8::from(!uninstall::delete_ca_keys()))
}

#[cfg(target_os = "macos")]
fn clean_up(_silent: bool) -> ExitCode {
    only_windows()
}

#[cfg(windows)]
fn dialogs() -> ExitCode {
    ExitCode::from(uninstall::dialogs())
}

#[cfg(not(windows))]
fn dialogs() -> ExitCode {
    only_windows()
}

#[cfg(not(windows))]
fn only_windows() -> ExitCode {
    eprintln!("webstack: only Windows needs this");
    ExitCode::from(2)
}

/// The helper changes the system store on Linux.
#[cfg(target_os = "linux")]
fn system_store() -> Option<Box<dyn webstack_certs::SystemStore>> {
    use webstack_helper::client;
    use webstack_rpc::RpcError;

    struct Helper;

    impl webstack_certs::SystemStore for Helper {
        fn install(&self, pem: &str) -> Result<(), RpcError> {
            client::ca_install(pem).map(drop)
        }
        fn remove(&self) -> Result<(), RpcError> {
            client::ca_remove()
        }
    }
    Some(Box::new(Helper))
}

#[cfg(not(target_os = "linux"))]
fn system_store() -> Option<Box<dyn webstack_certs::SystemStore>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(v: &[&str]) -> Vec<OsString> {
        v.iter().map(OsString::from).collect()
    }

    #[test]
    fn shim_by_name() {
        assert_eq!(
            role(Path::new("/x/shims/php"), &os(&["-v"])),
            Role::Shim { name: "php".into() }
        );
        assert_eq!(
            role(Path::new("C:/x/shims/Node.exe"), &[]),
            Role::Shim {
                name: "node".into()
            }
        );
    }

    #[test]
    fn subcommands() {
        let w = Path::new("/x/webstack");
        assert_eq!(role(w, &os(&["--version"])), Role::Version);
        assert_eq!(role(w, &[]), Role::Help);
        assert_eq!(role(w, &os(&["supervise"])), Role::Supervise { data: None });
        assert_eq!(
            role(w, &os(&["supervise", "--data", "/d"])),
            Role::Supervise {
                data: Some("/d".into())
            }
        );
        assert!(matches!(
            role(w, &os(&["supervise", "--data"])),
            Role::Usage(_)
        ));
        assert_eq!(
            role(w, &os(&["guard", "--fd", "3"])),
            Role::Guard(os(&["--fd", "3"]))
        );
        assert_eq!(
            role(w, &os(&["limited", "p", "--x"])),
            Role::Limited(os(&["p", "--x"]))
        );
        assert_eq!(
            role(w, &os(&["helper", "serve"])),
            Role::Helper(os(&["serve"]))
        );
        for name in [
            "/usr/libexec/webstack/webstack-helper",
            "/Library/PrivilegedHelperTools/dev.webstack.helper",
        ] {
            let w = Path::new(name);
            assert_eq!(role(w, &os(&["serve"])), Role::Helper(os(&["serve"])));
            assert_eq!(role(w, &os(&["--version"])), Role::Version);
        }
        // PHP adds the arguments that the program gave to `mail()`.
        assert_eq!(
            role(w, &os(&["block-mail", "/m", "/l", "-t", "-f", "a@b.test"])),
            Role::BlockMail {
                mark: "/m".into(),
                log: "/l".into()
            }
        );
        assert!(matches!(
            role(w, &os(&["block-mail", "/m"])),
            Role::Usage(_)
        ));
        assert_eq!(
            role(w, &os(&["data-folder", "/d"])),
            Role::DataFolder("/d".into())
        );
        assert_eq!(role(w, &os(&["data-folder"])), Role::ShowDataFolder);
        for (args, silent) in [
            (&["clean-up"][..], false),
            (&["clean-up", "--silent"], true),
        ] {
            assert_eq!(role(w, &os(args)), Role::CleanUp { silent });
        }
        assert_eq!(role(w, &os(&["clean-up", "--dialogs"])), Role::Dialogs);
        assert!(matches!(role(w, &os(&["clean-up", "x"])), Role::Usage(_)));
        assert!(matches!(role(w, &os(&["delete-data"])), Role::Usage(_)));
        assert!(matches!(role(w, &os(&["move-data", "/a"])), Role::Usage(_)));
        assert_eq!(role(w, &os(&["start"])), Role::Cli(os(&["start"])));
    }
}
