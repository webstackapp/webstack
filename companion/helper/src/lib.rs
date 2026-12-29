//! Hosts file, ports 80/443 and the root helper (architecture.md 9).
//!
//! - [`HelperMethods`]: the companion methods `hosts.*`, `ports.acquire` and
//!   `helper.*`. They run as the user.
//! - [`run`]: the helper role. It runs as root on macOS and Linux.
//!   Everything that comes from its socket is untrusted: it accepts one user,
//!   fixed commands, and no paths or program names (SYS-3).

#[cfg(target_os = "linux")]
mod ca;
#[cfg(unix)]
pub mod client;
mod hosts;
mod methods;
#[cfg(unix)]
mod proto;
#[cfg(unix)]
mod server;
#[cfg(unix)]
mod setup;
#[cfg(unix)]
mod sockets;
#[cfg(windows)]
mod windows;

pub use methods::HelperMethods;
#[cfg(target_os = "linux")]
pub use setup::configured_uid;
#[cfg(unix)]
pub use sockets::peer_uid;
use std::ffi::OsString;
#[cfg(windows)]
pub use windows::{permission_needs_dialog, remove_hosts_block, remove_hosts_permission};

#[cfg(unix)]
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// File names (without extension) of the installed helper. A program with
/// such a name always has the helper role.
pub const PROGRAM_NAMES: [&str; 2] = ["webstack-helper", "dev.webstack"];

/// Runs the helper role: `serve`, `install` or `uninstall`, with `--uid <n>`.
/// Returns the exit code.
#[cfg(unix)]
pub fn run(args: &[OsString]) -> u8 {
    let result = match parse(args) {
        Ok(("serve", uid)) => server::run(uid),
        Ok(("install", Some(uid))) => setup::install(uid),
        Ok(("install", None)) => Err("install needs --uid".into()),
        Ok(("uninstall", _)) => setup::uninstall().and_then(|()| setup::stop_service()),
        Ok((other, _)) => Err(format!("unknown command: {other}")),
        Err(e) => Err(e),
    };
    match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("webstack helper: {e}");
            1
        }
    }
}

#[cfg(unix)]
fn parse(args: &[OsString]) -> Result<(&str, Option<u32>), String> {
    let args: Option<Vec<&str>> = args.iter().map(|a| a.to_str()).collect();
    match args.as_deref() {
        Some([command]) => Ok((command, None)),
        Some([command, "--uid", uid]) => match uid.parse() {
            Ok(uid) => Ok((command, Some(uid))),
            Err(_) => Err("--uid needs a number".into()),
        },
        _ => Err("usage: serve|install|uninstall [--uid <n>]".into()),
    }
}

#[cfg(not(unix))]
pub fn run(_args: &[OsString]) -> u8 {
    eprintln!("webstack: Windows has no helper");
    2
}
