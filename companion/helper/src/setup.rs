//! The root step (architecture.md 9.1): puts the helper in place and starts it, or
//! removes everything that the app changed as root.

use crate::hosts;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::process::{Command, Stdio};

#[cfg(target_os = "macos")]
mod os {
    pub const BIN: &str = "/Library/PrivilegedHelperTools/dev.webstack.helper";
    pub const UNIT: &str = "/Library/LaunchDaemons/dev.webstack.helper.plist";
    pub const SERVICE: &str = "system/dev.webstack.helper";
}

#[cfg(not(target_os = "macos"))]
mod os {
    /// Files of the deb, rpm and pacman packages.
    pub const PACKAGE_BIN: &str = "/usr/libexec/webstack/webstack-helper";
    /// Files of the root step, for the AppImage. A package never has files in
    /// these folders, so the two cannot damage each other.
    pub const BIN: &str = "/usr/local/libexec/webstack-helper";
    pub const UNIT: &str = "/etc/systemd/system/webstack-helper.service";
    pub const SERVICE: &str = "webstack-helper.service";
    pub const FOLDER: &str = "/etc/webstack";
    pub const CONF: &str = "/etc/webstack/helper.conf";
}

use os::*;

pub fn require_root() -> Result<(), String> {
    // SAFETY: plain syscalls. New files are readable for all users and
    // writable only for root, whatever the caller had set.
    unsafe {
        libc::umask(0o022);
        if libc::geteuid() != 0 {
            return Err("this command needs root".into());
        }
    }
    Ok(())
}

/// The files of the helper are there. It can still be stopped.
pub fn installed() -> bool {
    let exists = |p: &str| Path::new(p).exists();
    #[cfg(target_os = "macos")]
    return exists(BIN) && exists(UNIT);
    #[cfg(not(target_os = "macos"))]
    return exists(CONF) && (exists(BIN) || exists(PACKAGE_BIN));
}

/// The helper of the installed package, if there is one.
#[cfg(not(target_os = "macos"))]
pub fn packaged() -> Option<&'static Path> {
    Some(Path::new(PACKAGE_BIN)).filter(|p| p.exists())
}

pub fn install(uid: u32) -> Result<(), String> {
    require_root()?;
    // SAFETY: plain call; only the null check uses the result.
    if uid == 0 || unsafe { libc::getpwuid(uid).is_null() } {
        return Err(format!("uid {uid} is not a normal user"));
    }
    install_files(uid)?;
    start_service()
}

#[cfg(target_os = "macos")]
fn install_files(uid: u32) -> Result<(), String> {
    copy_program(BIN)?;
    let plist =
        include_str!("../files/dev.webstack.helper.plist").replace("@UID@", &uid.to_string());
    write(UNIT, plist.as_bytes(), 0o644)
}

/// Reads a line such as `"dev.webstack.helper" => disabled`.
#[cfg(target_os = "macos")]
fn is_disabled(list: &str) -> bool {
    list.lines()
        .filter_map(|l| l.split_once("=>"))
        .any(|(name, state)| {
            SERVICE.strip_prefix("system/") == Some(name.trim().trim_matches('"'))
                && matches!(state.trim(), "disabled" | "true")
        })
}

#[cfg(target_os = "macos")]
fn start_service() -> Result<(), String> {
    const LAUNCHCTL: &str = "/bin/launchctl";
    // Stop an older version. This fails if there is none.
    let _ = tool(&[LAUNCHCTL, "bootout", SERVICE]);
    // launchd keeps a record of each `enable` for ever, so this is only for a
    // service that somebody disabled (SYS-6).
    let disabled = Command::new(LAUNCHCTL)
        .args(["print-disabled", "system"])
        .output();
    if disabled.is_ok_and(|o| is_disabled(&String::from_utf8_lossy(&o.stdout))) {
        tool(&[LAUNCHCTL, "enable", SERVICE])?;
    }
    // The old service can take a moment to go away.
    let mut result = Ok(());
    for _ in 0..20 {
        result = tool(&[LAUNCHCTL, "bootstrap", "system", UNIT]);
        if result.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    result
}

#[cfg(not(target_os = "macos"))]
const SYSTEMCTL: &str = "/usr/bin/systemctl";

#[cfg(not(target_os = "macos"))]
fn install_files(uid: u32) -> Result<(), String> {
    if !Path::new("/run/systemd/system").is_dir() {
        return Err("the helper needs systemd, and this system does not use it".into());
    }
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    if me == Path::new(PACKAGE_BIN) {
        // The package has the unit. An older one in /etc would hide it.
        remove(UNIT)?;
        remove(BIN)?;
    } else {
        copy_program(BIN)?;
        let unit = include_str!("../files/webstack-helper.service").replace(PACKAGE_BIN, BIN);
        write(UNIT, unit.as_bytes(), 0o644)?;
    }
    write(CONF, format!("uid={uid}\n").as_bytes(), 0o644)
}

#[cfg(not(target_os = "macos"))]
fn start_service() -> Result<(), String> {
    tool(&[SYSTEMCTL, "daemon-reload"])?;
    tool(&[SYSTEMCTL, "enable", SERVICE])?;
    tool(&[SYSTEMCTL, "restart", SERVICE])
}

/// The user in the configuration file.
pub fn configured_uid() -> Result<u32, String> {
    #[cfg(target_os = "macos")]
    return Err("serve needs --uid".into());
    #[cfg(not(target_os = "macos"))]
    std::fs::read_to_string(CONF)
        .map_err(|e| format!("{CONF}: {e}"))?
        .lines()
        .find_map(|l| l.strip_prefix("uid=")?.trim().parse().ok())
        .ok_or(format!("{CONF} has no uid"))
}

/// Removes each change that needed root (SYS-6). The service can still run
/// after this; `stop_service` stops it.
pub fn uninstall() -> Result<(), String> {
    require_root()?;
    hosts::apply(&hosts::path(), &[]).map_err(|e| format!("hosts file: {e}"))?;
    #[cfg(target_os = "linux")]
    crate::ca::remove().map_err(|e| e.message)?;
    #[cfg(not(target_os = "macos"))]
    {
        // Without systemd there is no service to disable.
        let _ = tool(&[SYSTEMCTL, "disable", SERVICE]);
        remove(CONF)?;
        let _ = std::fs::remove_dir(FOLDER);
    }
    remove(UNIT)?;
    remove(BIN)
}

/// Stops the service. The service can call this itself.
pub fn stop_service() -> Result<(), String> {
    let _ = std::fs::remove_file(crate::proto::SOCKET);
    #[cfg(target_os = "macos")]
    let _ = tool(&["/bin/launchctl", "bootout", SERVICE]);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = tool(&[SYSTEMCTL, "stop", "--no-block", SERVICE]);
        let _ = tool(&[SYSTEMCTL, "daemon-reload"]);
    }
    Ok(())
}

/// Copies this program. The new file gets only the bytes, so macOS does not
/// copy the quarantine attribute of a downloaded app.
fn copy_program(to: &str) -> Result<(), String> {
    let bytes = std::env::current_exe()
        .and_then(std::fs::read)
        .map_err(|e| format!("cannot read the program: {e}"))?;
    write(to, &bytes, 0o755)
}

/// Writes a new file and renames it, so the old one can be in use.
pub fn write(path: &str, bytes: &[u8], mode: u32) -> Result<(), String> {
    let path = Path::new(path);
    let folder = path.parent().unwrap_or(Path::new("/"));
    let tmp = path.with_extension("webstack-new");
    let work = || {
        std::fs::create_dir_all(folder)?;
        let meta = std::fs::metadata(folder)?;
        if meta.uid() != 0 || meta.mode() & 0o002 != 0 {
            return Err(std::io::Error::other("other users can change the folder"));
        }
        let _ = std::fs::remove_file(&tmp);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.set_permissions(std::fs::Permissions::from_mode(mode))?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    };
    work().map_err(|e| format!("cannot write {}: {e}", path.display()))
}

/// Removes a file. It is fine if there is none.
pub fn remove(path: &str) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("cannot remove {path}: {e}"))
        }
        _ => Ok(()),
    }
}

/// Runs a system tool by its fixed path, with a fixed environment.
pub fn tool(argv: &[&str]) -> Result<(), String> {
    let out = Command::new(argv[0])
        .args(&argv[1..])
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C")
        .current_dir("/")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("{}: {e}", argv[0]))?;
    if out.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&out.stderr);
    Err(format!(
        "{}: {} {}",
        argv.join(" "),
        out.status,
        text.trim()
    ))
}
