//! What the uninstallers run (SYS-6): the one for Windows, and the
//! script of the Linux packages.

use std::io::{ErrorKind, Result};
use std::path::Path;

#[cfg(any(windows, test))]
const HOSTS_BLOCK: u8 = 1;
#[cfg(any(windows, test))]
const HOSTS_PERMISSION: u8 = 2;
#[cfg(any(windows, test))]
const TRUST: u8 = 4;
#[cfg(any(windows, test))]
const COMMANDS: u8 = 8;
#[cfg(any(windows, test))]
const KEY: u8 = 16;

/// The changes that show a dialog of Windows at their removal. The uninstaller
/// explains them before.
#[cfg(windows)]
pub fn dialogs() -> u8 {
    let permission = webstack_helper::permission_needs_dialog();
    let trust = webstack_certs::in_windows().unwrap_or(true);
    u8::from(permission) * HOSTS_PERMISSION + u8::from(trust) * TRUST
}

/// Removes the changes to the system. The exit code has one bit for each
/// change that is still there; `app/build/installer.nsh` reads it.
/// `silent`: shows no dialog, and leaves what needs one. The file
/// `logs/uninstall.log` then says what is still there.
#[cfg(windows)]
pub fn clean_up(silent: bool) -> u8 {
    let mut left = 0;
    let mut note = |bit: u8, result: std::result::Result<(), String>| {
        if let Err(message) = result {
            eprintln!("webstack: {message}");
            left |= bit;
        }
    };
    let hosts = webstack_helper::remove_hosts_block();
    note(HOSTS_BLOCK, hosts.map_err(|e| e.message));
    let permission = webstack_helper::remove_hosts_permission(silent);
    note(HOSTS_PERMISSION, permission.map_err(|e| e.message));
    let trust = webstack_certs::remove_from_windows(silent);
    note(TRUST, trust.map_err(|e| e.message));
    // The same data folder as in `installer.nsh`.
    let data = webstack_cli::app_folder().unwrap_or_default();
    note(COMMANDS, webstack_path::remove_from_windows(&data));
    // The user can say no to the dialog of the CA.
    note(KEY, delete_key(&data));
    if silent && let Err(e) = write_log(&data, left) {
        eprintln!("webstack: {e}");
    }
    left
}

#[cfg(any(windows, test))]
fn write_log(data: &Path, left: u8) -> Result<()> {
    let folder = data.join("logs");
    if !folder.is_dir() {
        return Ok(());
    }
    let changes = [
        (HOSTS_BLOCK, "The Webstack block in the hosts file."),
        (
            HOSTS_PERMISSION,
            "The permission of the user to change the hosts file.",
        ),
        (
            TRUST,
            "The trust in the certificate \"Webstack Local CA\" of the user.",
        ),
        (COMMANDS, "The folders of Webstack in the Path of the user."),
        (
            KEY,
            "The private key of the local certificate authority: ca\\root-key.pem in the data folder. Delete this file.",
        ),
    ];
    let mut text = String::from("The silent uninstallation of Webstack is complete.\r\n");
    if left == 0 {
        text += "No change to the system is still there.\r\n";
    } else {
        text += "These changes are still there:\r\n";
        for (_, change) in changes.iter().filter(|(bit, _)| left & bit != 0) {
            text += &format!("- {change}\r\n");
        }
    }
    std::fs::write(folder.join("uninstall.log"), text)
}

/// Deletes the private key of the local CA. Root does this for each user, when
/// a package is removed. False if a key can still be there.
///
/// Root must not work in the folder of a user, who can put links there. So a
/// process with the rights of the user does the work.
#[cfg(target_os = "linux")]
pub fn delete_ca_keys() -> bool {
    // SAFETY: a plain syscall.
    if unsafe { libc::geteuid() } == 0 {
        // One user must not stop the others.
        let failed = users::all().iter().filter(|u| !u.delete_key()).count();
        return failed == 0;
    }
    // The usual folder can also have a key, for example from an earlier
    // installation.
    let folders = [webstack_cli::app_folder(), webstack_cli::usual_folder()];
    let mut ok = true;
    for data in folders.iter().flatten() {
        if let Err(e) = delete_key(data) {
            eprintln!("webstack: {e}");
            ok = false;
        }
    }
    ok
}

/// A folder that the user selected can be on a disk that is not connected.
#[cfg(any(windows, target_os = "linux"))]
fn delete_key(data: &Path) -> std::result::Result<(), String> {
    let error = |why| format!("private key of the CA in {}: {why}", data.display());
    if webstack_cli::selected_folder().as_deref() == Some(data) && !data.exists() {
        return Err(error("the folder does not exist".into()));
    }
    webstack_certs::delete_key(data).map_err(|e| error(e.to_string()))
}

#[cfg(target_os = "linux")]
mod users {
    use std::ffi::{CStr, OsStr};
    use std::io::{Error, ErrorKind};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// A home folder on a network can be slow. The removal must not wait for it.
    const TIMEOUT: Duration = Duration::from_secs(5);

    pub struct User {
        uid: u32,
        gid: u32,
        home: PathBuf,
    }

    /// The users that can have a data folder. The app does not run as root.
    pub fn all() -> Vec<User> {
        let mut users: Vec<User> = Vec::new();
        let mut add = |entry: *const libc::passwd| {
            // SAFETY: the entry is valid until the next call for an entry, and
            // the home folder is a text or null.
            let user = unsafe {
                let e = &*entry;
                if e.pw_dir.is_null() {
                    return;
                }
                let home = OsStr::from_bytes(CStr::from_ptr(e.pw_dir).to_bytes());
                User {
                    uid: e.pw_uid,
                    gid: e.pw_gid,
                    home: home.into(),
                }
            };
            if user.uid != 0 && user.may_have_a_ca() && users.iter().all(|u| u.uid != user.uid) {
                users.push(user);
            }
        };
        // SAFETY: this process has only one thread. The pointers are valid
        // until the next call.
        unsafe {
            libc::setpwent();
            loop {
                let entry = libc::getpwent();
                if entry.is_null() {
                    break;
                }
                add(entry);
            }
            libc::endpwent();
            // The list can be without the users of a directory service.
            if let Ok(uid) = webstack_helper::configured_uid() {
                let entry = libc::getpwuid(uid);
                if !entry.is_null() {
                    add(entry);
                }
            }
        }
        users
    }

    impl User {
        /// Root cannot read each home folder, for example on a network.
        fn may_have_a_ca(&self) -> bool {
            let missing =
                |e: Error| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory);
            let selected = Path::new(".config/Webstack").join(webstack_cli::SELECTED);
            self.home.is_absolute()
                && [Path::new(".local/share/webstack/ca"), &selected]
                    .iter()
                    .any(|p| !self.home.join(p).symlink_metadata().is_err_and(missing))
        }

        /// The same command with the rights of the user. Rust also removes the
        /// other groups of root.
        pub fn delete_key(&self) -> bool {
            let run = || -> std::io::Result<bool> {
                let mut child = Command::new(std::env::current_exe()?)
                    .arg("clean-up")
                    .env_clear()
                    .env("HOME", &self.home)
                    .current_dir("/")
                    .stdin(Stdio::null())
                    .uid(self.uid)
                    .gid(self.gid)
                    .spawn()?;
                let end = Instant::now() + TIMEOUT;
                while Instant::now() < end {
                    if let Some(status) = child.try_wait()? {
                        return Ok(status.success());
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                child.kill()?;
                Ok(false)
            };
            run().unwrap_or_else(|e| {
                eprintln!("webstack: user {}: {e}", self.uid);
                false
            })
        }
    }
}

/// The files and folders of the data folder (architecture.md 3.2), but not
/// `projects/`.
pub const DATA: [&str; 16] = [
    "settings.json",
    "shim-index.json",
    "instances",
    "catalog",
    "builds",
    "downloads",
    "ca",
    "certs",
    "config",
    "data",
    "run",
    "logs",
    "shims",
    "npm",
    "backups",
    "settings.json.tmp",
];

const SETTINGS: &str = "settings.json";

/// Deletes what Webstack made in its data folder. Other files stay, because a
/// user can have a project in this folder, or in its folder `projects`. Returns
/// false if something of Webstack is still there.
pub fn delete_data(dir: &Path) -> bool {
    // Never in a folder that is not a data folder.
    if !dir.join(SETTINGS).is_file() {
        return false;
    }
    let mut ok = true;
    delete_own(dir, &mut |e| {
        eprintln!("webstack: {e}");
        ok = false;
    });
    // Without the settings, a second try is not possible.
    if ok && let Err(e) = std::fs::remove_file(dir.join(SETTINGS)) {
        eprintln!("webstack: {e}");
        ok = false;
    }
    // Only if it is empty.
    let _ = std::fs::remove_dir(dir);
    ok
}

/// Deletes the files and folders of Webstack, but not the settings.
pub fn delete_own(dir: &Path, failed: &mut dyn FnMut(std::io::Error)) {
    let mut note = |r: Result<()>| {
        if let Err(e) = r
            && e.kind() != ErrorKind::NotFound
        {
            failed(e);
        }
    };
    for name in DATA.iter().filter(|n| **n != SETTINGS) {
        note(delete(&dir.join(name)));
    }
    let projects = dir.join("projects");
    for entry in std::fs::read_dir(&projects).into_iter().flatten().flatten() {
        let path = entry.path();
        let own = path.extension().is_some_and(|e| e == "json" || e == "tmp");
        if own && path.is_file() {
            note(std::fs::remove_file(&path));
        }
    }
    // Only if it is empty.
    let _ = std::fs::remove_dir(&projects);
}

/// Does not follow links.
fn delete(path: &Path) -> Result<()> {
    if std::fs::symlink_metadata(path)?.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn folder(files: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for f in files {
            let path = dir.path().join("data").join(f);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "x").unwrap();
        }
        dir
    }

    const OWN: [&str; 5] = [
        "settings.json",
        "builds/php/8.3.1-1/php.exe",
        "ca/root-key.pem",
        "config/projects/shop/nginx.conf",
        "projects/shop.json",
    ];

    #[test]
    fn the_log_says_what_is_still_there() {
        let dir = folder(&["settings.json"]);
        let data = dir.path().join("data");
        write_log(&data, TRUST).unwrap();
        assert!(!data.join("logs").exists());
        fs::create_dir(data.join("logs")).unwrap();
        let log = |left| {
            write_log(&data, left).unwrap();
            fs::read_to_string(data.join("logs/uninstall.log")).unwrap()
        };
        assert!(log(0).ends_with("No change to the system is still there.\r\n"));
        let text = log(TRUST | HOSTS_PERMISSION);
        assert!(text.contains("- The trust in") && text.contains("- The permission"));
        assert_eq!(text.lines().count(), 4);
        assert_eq!(log(0x1f).lines().count(), 7);
    }

    #[test]
    fn deletes_the_data_folder() {
        let dir = folder(&OWN);
        assert!(delete_data(&dir.path().join("data")));
        assert!(!dir.path().join("data").exists());
    }

    #[test]
    fn keeps_the_files_of_the_user() {
        let own = ["shop/index.php", "projects/blog/composer.json"];
        let dir = folder(&[&OWN[..], &own].concat());
        let data = dir.path().join("data");
        assert!(delete_data(&data));
        for f in own {
            assert!(data.join(f).exists(), "{f}");
        }
        for f in OWN {
            assert!(!data.join(f).exists(), "{f}");
        }
    }

    #[test]
    fn refuses_a_different_folder() {
        let dir = folder(&["data/x", "logs/x"]);
        assert!(!delete_data(&dir.path().join("data")));
        assert!(dir.path().join("data/logs/x").exists());
    }
}
