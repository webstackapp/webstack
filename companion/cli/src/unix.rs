//! The Unix socket `<data>/run/core.sock`.

use std::io::{Error, ErrorKind, Result};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

pub type Stream = UnixStream;

/// The path of a socket must be shorter than 104 bytes on macOS.
const MAX: usize = 103;

pub struct Listener(UnixListener);

impl Listener {
    pub fn new(data: &Path) -> Result<Listener> {
        let run = data.join("run");
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&run)?;
        let mut path = run.join("core.sock");
        let _ = std::fs::remove_file(run.join(PLACE));
        if path.as_os_str().len() > MAX {
            path = short_path()?;
            // The terminal can have other variables, so it cannot find it.
            std::fs::write(run.join(PLACE), path.to_string_lossy().as_bytes())?;
        }
        // From the last run. Only one app uses a data folder.
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let listener = UnixListener::bind(&path)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        Ok(Listener(listener))
    }

    /// The next connection of this user.
    pub fn accept(&mut self) -> Result<Stream> {
        let (stream, _) = self.0.accept()?;
        // SAFETY: no preconditions.
        if webstack_helper::peer_uid(&stream)? != unsafe { libc::getuid() } {
            return Err(Error::from(ErrorKind::PermissionDenied));
        }
        Ok(stream)
    }
}

/// The file with the path of the socket, if the socket is not in the data folder.
const PLACE: &str = "core.sock.path";

fn short_path() -> Result<PathBuf> {
    let base = std::env::var_os("XDG_RUNTIME_DIR").filter(|d| !d.is_empty());
    let base = base.map_or_else(std::env::temp_dir, PathBuf::from);
    // SAFETY: no preconditions.
    let user = unsafe { libc::getuid() };
    let dir = base.join(format!("webstack-{user}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    // A different user can make this folder first.
    let found = std::fs::symlink_metadata(&dir)?;
    use std::os::unix::fs::MetadataExt;
    if !found.is_dir() || found.uid() != user || found.mode() & 0o077 != 0 {
        let message = format!("{} is not a private folder", dir.display());
        return Err(Error::new(ErrorKind::PermissionDenied, message));
    }
    Ok(dir.join(format!("core-{}.sock", std::process::id())))
}

pub fn connect(data: &Path) -> Result<Stream> {
    let run = data.join("run");
    let path = std::fs::read_to_string(run.join(PLACE))
        .map_or_else(|_| run.join("core.sock"), PathBuf::from);
    UnixStream::connect(path)
}

/// Waits until the other side has the answer. A socket does this itself.
pub fn finish(_stream: Stream) {}
