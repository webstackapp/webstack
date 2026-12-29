//! System dependencies (catalog.md 7): software outside the data folder,
//! for example the Visual C++ runtime on Windows.

use crate::download::Downloader;
use crate::install::Progress;
use crate::model::Sysdep;
use crate::{Error, Result};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use webstack_rpc::TaskPhase;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

/// Only Windows has a system dependency.
#[cfg(not(windows))]
mod platform {
    use super::*;

    const NAME: &str = "a system dependency";

    pub fn file_version(_: &str) -> Result<Option<[u16; 4]>> {
        Err(Error::NotSupported(NAME))
    }

    pub fn run(_: &Path, _: &str, _: &[String], _: &mut dyn FnMut()) -> Result<()> {
        Err(Error::NotSupported(NAME))
    }
}

/// The lowest version of the files. `None` if one is missing.
pub fn version(dep: &Sysdep) -> Result<Option<String>> {
    let mut lowest = None;
    for file in &dep.check.files {
        let Some(v) = platform::file_version(file)? else {
            return Ok(None);
        };
        lowest = Some(lowest.map_or(v, |l: [u16; 4]| l.min(v)));
    }
    Ok(lowest.map(|v| v.map(|n| n.to_string()).join(".")))
}

/// Downloads the installer into `dir`, checks its signature and runs it with
/// admin rights. It can end with no error and still need a restart of the
/// system, so check the version after it.
pub fn install(
    dl: &Downloader,
    dep: &Sysdep,
    dir: &Path,
    cancel: &AtomicBool,
    progress: Progress,
) -> Result<()> {
    // A new folder, so no other file is next to the installer.
    remove(dir)?;
    fs::create_dir_all(dir)?;
    let source = &dep.install;
    let file = dir.join(format!("{}.exe", dep.id));
    let mut size = 0;
    let result = dl
        .fetch_unknown(&source.url, &file, cancel, &mut |got, total| {
            size = got;
            progress(TaskPhase::Download, got, total);
        })
        .and_then(|()| {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            progress(TaskPhase::Verify, size, size);
            let signer = &source.verify.authenticode_subject;
            platform::run(&file, signer, &source.args, &mut || {
                progress(TaskPhase::Install, size, size);
            })
        });
    // The next install or `clean` removes what stays.
    let _ = remove(dir);
    result
}

fn remove(dir: &Path) -> std::io::Result<()> {
    if dir.exists() {
        fs::remove_dir_all(dir)?;
    }
    Ok(())
}
