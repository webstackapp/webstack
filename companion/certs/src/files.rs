//! Files that only the user can read.

use crate::{Result, internal};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

/// Makes a folder that only the user can open. An existing folder gets the
/// same rights.
pub fn private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)
        .and_then(|()| platform::restrict(dir))
        .map_err(|e| internal(&format!("make the folder {}", dir.display()), e))
}

/// Writes a file in one step: a reader sees the old file or the new one.
/// The file is readable only by the user from the start.
pub fn write(path: &Path, data: &[u8]) -> Result<()> {
    write_all(&[(path, data)])
}

/// The same for files that belong together. They change directly after each
/// other, when all of the data is on the disk.
pub fn write_all(list: &[(&Path, &[u8])]) -> Result<()> {
    let mut ready = Vec::new();
    for (path, data) in list {
        ready.push((prepare(path, data)?, path));
    }
    for (tmp, path) in ready {
        fs::rename(tmp, path).map_err(|e| internal(&format!("write {}", path.display()), e))?;
    }
    Ok(())
}

/// Writes the data to a temporary file next to `path`.
fn prepare(path: &Path, data: &[u8]) -> Result<PathBuf> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let run = || {
        // What a crash left. `create_new` then also refuses a link.
        match fs::remove_file(&tmp) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let mut o = OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        let mut f = o.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()
    };
    run().map_err(|e| internal(&format!("write {}", path.display()), e))?;
    Ok(tmp)
}

/// `None` if the file does not exist.
pub fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(internal(&format!("read {}", path.display()), e)),
    }
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
mod platform {
    use std::fs::{self, Permissions};
    use std::io;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    pub fn restrict(dir: &Path) -> io::Result<()> {
        fs::set_permissions(dir, Permissions::from_mode(0o700))
    }
}

/// The folder does not use the rights of the data folder: also administrators
/// have no access.
#[cfg(windows)]
mod platform {
    pub use webstack_supervisor::access::restrict;
}
