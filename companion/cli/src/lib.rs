//! The `webstack` command (CLI-20, architecture.md 12).
//!
//! `list` and `which` read only `shim-index.json`, so they work without the
//! app. The other commands ask the app through a Unix socket or a named pipe.
//! The companion of the app opens it ([`CliMethods`]), because Node cannot set
//! who may connect to a named pipe.

#[cfg_attr(unix, path = "unix.rs")]
#[cfg_attr(windows, path = "windows.rs")]
mod channel;
mod command;
mod server;

pub use command::{HELP, run};
pub use server::CliMethods;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The data folder: the one that has this program in its folder for the
/// shims, or the one that the app uses.
pub fn data_folder() -> Option<PathBuf> {
    own_folder().or_else(app_folder)
}

fn own_folder() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    #[cfg(unix)]
    let exe = exe.canonicalize().unwrap_or(exe);
    let shims = exe.parent().filter(|p| p.ends_with("shims"))?;
    shims.parent().map(PathBuf::from)
}

/// The data folder of the app. The result must equal the one of
/// `DataFolderChoice` in the app.
pub fn app_folder() -> Option<PathBuf> {
    if let Some(data) = var("WEBSTACK_DATA") {
        return Some(data.into());
    }
    selected_folder().or_else(usual_folder)
}

/// The folder that the user selected. The app keeps its path in the
/// folder that Electron calls `userData`.
pub fn selected_folder() -> Option<PathBuf> {
    let profile = if cfg!(windows) {
        PathBuf::from(var("APPDATA")?)
    } else if cfg!(target_os = "macos") {
        home()?.join("Library/Application Support")
    } else {
        absolute("XDG_CONFIG_HOME").or_else(|| Some(home()?.join(".config")))?
    };
    read_selected(&profile.join("Webstack").join(SELECTED))
}

/// The file with the path of the selected folder.
pub const SELECTED: &str = "data-folder.json";

fn read_selected(file: &Path) -> Option<PathBuf> {
    #[derive(serde::Deserialize)]
    struct Selected {
        path: PathBuf,
    }
    let selected: Selected = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    Some(selected.path).filter(|p| p.is_absolute())
}

/// The usual folder of this system.
pub fn usual_folder() -> Option<PathBuf> {
    if cfg!(windows) {
        return Some(r"C:\Webstack".into());
    }
    if cfg!(target_os = "macos") {
        return Some(home()?.join("Library/Application Support/Webstack"));
    }
    let base = absolute("XDG_DATA_HOME").or_else(|| Some(home()?.join(".local/share")))?;
    Some(base.join("webstack"))
}

fn var(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|v| !v.is_empty())
}

fn home() -> Option<PathBuf> {
    var("HOME").map(PathBuf::from)
}

/// The XDG specification says that a relative path is not valid.
fn absolute(name: &str) -> Option<PathBuf> {
    var(name).map(PathBuf::from).filter(|p| p.is_absolute())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_selected_folder() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(SELECTED);
        assert_eq!(read_selected(&file), None);
        let data = dir.path().join("a b");
        for (path, expected) in [(data.to_str().unwrap(), Some(data.clone())), ("a/b", None)] {
            let text = serde_json::json!({ "schema": 1, "path": path }).to_string();
            std::fs::write(&file, text).unwrap();
            assert_eq!(read_selected(&file), expected);
        }
        std::fs::write(&file, "{").unwrap();
        assert_eq!(read_selected(&file), None);
    }
}
