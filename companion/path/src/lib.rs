//! Puts the folder of the shims on the `PATH` of new terminals
//! (architecture.md 7). It changes only settings of the user: the profiles of
//! zsh, bash and fish, or the `Path` of the user on Windows.

#[cfg(unix)]
mod profile;
#[cfg(unix)]
mod shell;
#[cfg_attr(unix, path = "unix.rs")]
#[cfg_attr(windows, path = "windows.rs")]
mod system;

use serde_json::{Value, json};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
#[cfg(windows)]
pub use system::remove_from_windows;
use webstack_rpc::{ErrorCode, PathInstallParams, PathProgram, PathStatusParams, RpcError, method};
use webstack_supervisor::methods::{Context, Methods, params};

/// What goes to the start of `PATH`.
pub struct Folders {
    pub shims: PathBuf,
    /// The commands of the packages of `npm install -g`.
    pub npm: PathBuf,
    /// The lines in the profiles do nothing without this file.
    #[cfg_attr(windows, allow(dead_code))]
    pub app: Option<PathBuf>,
}

impl Folders {
    pub fn new(data: &Path) -> Folders {
        let npm = data.join("npm");
        Folders {
            shims: data.join("shims"),
            npm: if cfg!(windows) { npm } else { npm.join("bin") },
            app: None,
        }
    }

    /// The programs that a terminal with this `PATH` starts in place of a shim.
    fn before(&self, commands: &[String], path: &OsStr) -> Vec<PathProgram> {
        webstack_shim::search::before_shims(commands, &self.shims, path)
            .into_iter()
            .map(|(command, path)| PathProgram {
                command: command.into(),
                path: path.to_string_lossy().into_owned(),
            })
            .collect()
    }
}

/// `path.status`, `path.install` and `path.remove`.
#[derive(Default)]
pub struct PathMethods {
    one: Mutex<()>,
}

impl Methods for PathMethods {
    fn names(&self) -> &'static [&'static str] {
        &[
            method::PATH_STATUS,
            method::PATH_INSTALL,
            method::PATH_REMOVE,
        ]
    }

    fn call(&self, method: &str, p: Value, cx: &Context) -> Result<Value, RpcError> {
        let Some(data) = cx.data.as_deref() else {
            let message = "the companion has no data folder";
            return Err(RpcError::new(ErrorCode::Internal, message, None));
        };
        let mut folders = Folders::new(data);
        let _one = self.one.lock().unwrap_or_else(PoisonError::into_inner);
        match method {
            method::PATH_STATUS => {
                let p: PathStatusParams = params(p)?;
                folders.app = p.app.map(PathBuf::from);
                let status = system::status(&folders, &p.commands).map_err(error)?;
                serde_json::to_value(status).map_err(|e| error(e.to_string()))
            }
            method::PATH_INSTALL => {
                let p: PathInstallParams = params(p)?;
                folders.app = p.app.map(PathBuf::from);
                system::install(&folders).map_err(error)?;
                Ok(json!({ "ok": true }))
            }
            method::PATH_REMOVE => {
                system::remove(&folders).map_err(error)?;
                Ok(json!({ "ok": true }))
            }
            _ => Err(RpcError::new(ErrorCode::MethodNotFound, method, None)),
        }
    }
}

fn error(message: String) -> RpcError {
    RpcError::new(ErrorCode::IoError, message, None)
}
