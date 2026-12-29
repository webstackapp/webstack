//! Install and remove builds (architecture.md 5.2 to 5.4). An install downloads each
//! artifact, unpacks to a temporary folder, relocates, writes `build.json`
//! and renames the folder into place.

use crate::download::Downloader;
use crate::model::{Build, Item, RelocateEntry, Requirement};
use crate::unpack::{self, Part};
use crate::{Error, Result, relocate};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use webstack_rpc::TaskPhase;

/// The file that marks a complete build folder.
pub const BUILD_JSON: &str = "build.json";
/// Start of the names of temporary folders in `builds/<pkg>/`.
const TMP: &str = ".tmp-";
/// A stopped download can continue for this time.
const KEEP_DOWNLOADS: Duration = Duration::from_secs(7 * 24 * 3600);
/// Virus scanners on Windows hold new files open for a moment.
const RENAME_WAIT: Duration = Duration::from_secs(if cfg!(windows) { 10 } else { 0 });
const REMOVE_WAIT: Duration = Duration::from_secs(if cfg!(windows) { 2 } else { 0 });

/// `build.json`. The core reads it, also when there is no catalog.
#[derive(Debug, Serialize)]
struct BuildRecord<'a> {
    package: &'a str,
    name: &'a str,
    kind: &'a str,
    line: &'a str,
    version: &'a str,
    revision: u32,
    /// SHA256 of each artifact.
    artifacts: Vec<String>,
    installed: String,
    /// Bytes of all files.
    size: u64,
    layout: &'a Value,
    extensions: &'a [Value],
    requires: &'a [Requirement],
    licences: &'a [String],
    notices: Option<&'a str>,
    /// Null: no file has the path of the build.
    relocated: Option<Relocated>,
}

/// The files that have the path of the build, for a move of the data folder.
#[derive(Debug, Serialize, Deserialize)]
struct Relocated {
    /// The path in the files.
    prefix: String,
    files: Vec<RelocateEntry>,
}

/// Progress callback: phase, bytes so far, total bytes (0: not known).
pub type Progress<'a> = &'a mut dyn FnMut(TaskPhase, u64, u64);

pub struct Paths {
    /// `<data>/builds`
    pub builds: PathBuf,
    /// `<data>/downloads`
    pub downloads: PathBuf,
}

impl Paths {
    pub fn new(data: &Path) -> Self {
        Self {
            builds: data.join("builds"),
            downloads: data.join("downloads"),
        }
    }

    /// Folder of a build: `builds/<pkg>/<version>-<revision>`. The names must
    /// not lead to a different folder.
    pub fn build(&self, package: &str, version: &str, revision: u32) -> Result<PathBuf> {
        check_name(package)?;
        check_name(version)?;
        Ok(self
            .builds
            .join(package)
            .join(format!("{version}-{revision}")))
    }

    /// Folder for the installer of a system dependency.
    pub fn sysdep(&self, id: &str) -> Result<PathBuf> {
        check_name(id)?;
        Ok(self.downloads.join(format!("sysdep-{id}")))
    }
}

/// A name from the catalog must not lead to a different folder.
fn check_name(name: &str) -> Result<()> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name.starts_with('.') {
        return Err(Error::BadCatalog(format!("bad name: {name}")));
    }
    Ok(())
}

/// Installs a build. Returns its folder. An installed build is not installed
/// again.
pub fn install(
    dl: &Downloader,
    paths: &Paths,
    item: Item,
    cancel: &AtomicBool,
    progress: Progress,
) -> Result<PathBuf> {
    let Build {
        version, revision, ..
    } = item.build;
    let dest = paths.build(&item.package.id, version, *revision)?;
    if dest.join(BUILD_JSON).is_file() {
        return Ok(dest);
    }
    let parent = dest.parent().expect("build dir has a parent");
    let files = download(dl, paths, item.build, cancel, progress)?;
    let tmp = temporary(parent, &format!("{version}-{revision}"));
    let result = (|| {
        fs::create_dir_all(&tmp)?;
        let size = unpack_all(item.build, &files, &tmp, cancel, progress)?;
        let prefix = dest
            .to_str()
            .ok_or_else(|| Error::Relocate("build path is not UTF-8".into()))?;
        for art in &item.build.artifacts {
            relocate::relocate(&tmp, prefix, &art.relocate)?;
        }
        let json = serde_json::to_vec_pretty(&record(item, size, prefix))
            .map_err(|e| Error::BadCatalog(e.to_string()))?;
        fs::write(tmp.join(BUILD_JSON), json)?;
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        if dest.exists() {
            fs::remove_dir_all(&dest)?; // a folder with no build.json is not a build
        }
        rename(&tmp, &dest, RENAME_WAIT)?;
        Ok(dest.clone())
    })();
    match &result {
        Ok(_) => {
            for f in &files {
                let _ = fs::remove_file(f);
            }
        }
        Err(_) => {
            let _ = fs::remove_dir_all(&tmp);
        }
    }
    result
}

fn download(
    dl: &Downloader,
    paths: &Paths,
    build: &Build,
    cancel: &AtomicBool,
    progress: Progress,
) -> Result<Vec<PathBuf>> {
    let total = build.artifacts.iter().map(|a| a.size).sum();
    let mut before = 0;
    let mut files = Vec::new();
    for art in &build.artifacts {
        files.push(dl.fetch(art, &paths.downloads, cancel, &mut |got, size| {
            let phase = if got == size {
                TaskPhase::Verify
            } else {
                TaskPhase::Download
            };
            progress(phase, before + got, total);
        })?);
        before += art.size;
    }
    Ok(files)
}

/// Returns the number of bytes in all files.
fn unpack_all(
    build: &Build,
    files: &[PathBuf],
    dir: &Path,
    cancel: &AtomicBool,
    progress: Progress,
) -> Result<u64> {
    // Without all sizes, the total is not known.
    let sizes: Option<Vec<u64>> = build.artifacts.iter().map(|a| a.unpacked_size).collect();
    let total = sizes.map_or(0, |s| s.iter().sum());
    let mut size = 0;
    let mut last = Instant::now();
    progress(TaskPhase::Unpack, 0, total);
    for (art, file) in build.artifacts.iter().zip(files) {
        let part = Part {
            strip: art.strip,
            exclude: &art.exclude,
        };
        unpack::unpack(file, art.format, dir, &art.target, part, &mut |n| {
            size += n;
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            if last.elapsed() >= Duration::from_millis(250) {
                progress(TaskPhase::Unpack, size, total);
                last = Instant::now();
            }
            Ok(())
        })?;
    }
    Ok(size)
}

fn record<'a>(item: Item<'a>, size: u64, prefix: &str) -> BuildRecord<'a> {
    let Item {
        package,
        line,
        build,
    } = item;
    let files: Vec<_> = build
        .artifacts
        .iter()
        .flat_map(|a| a.relocate.clone())
        .collect();
    BuildRecord {
        package: &package.id,
        name: &package.name,
        kind: &package.kind,
        line: &line.line,
        version: &build.version,
        revision: build.revision,
        artifacts: build
            .artifacts
            .iter()
            .map(|a| a.sha256.to_ascii_lowercase())
            .collect(),
        installed: OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .unwrap_or_default(),
        size,
        layout: &build.layout,
        extensions: &build.extensions,
        requires: &build.requires,
        licences: &build.licences,
        notices: build.notices.as_deref(),
        relocated: (!files.is_empty()).then(|| Relocated {
            prefix: prefix.into(),
            files,
        }),
    }
}

/// A build can work at a different path. False for a build of an earlier
/// version, which does not tell which files have its path.
pub fn can_move(dir: &Path) -> bool {
    // Only Linux has such builds.
    !cfg!(target_os = "linux") || read_record(dir).is_ok_and(|r| r.get("relocated").is_some())
}

/// Corrects the files of a build that was copied to `dir`.
pub fn moved(dir: &Path) -> Result<()> {
    let mut record = read_record(dir)?;
    let old = record.get("relocated").cloned().unwrap_or_default();
    let bad = |e: serde_json::Error| Error::Relocate(format!("{}: {e}", dir.display()));
    let Some(old) = serde_json::from_value::<Option<Relocated>>(old).map_err(bad)? else {
        return Ok(());
    };
    let prefix = dir
        .to_str()
        .ok_or_else(|| Error::Relocate("build path is not UTF-8".into()))?;
    relocate::relocate_again(dir, &old.prefix, prefix, &old.files)?;
    record["relocated"]["prefix"] = prefix.into();
    fs::write(
        dir.join(BUILD_JSON),
        serde_json::to_vec_pretty(&record).map_err(bad)?,
    )?;
    Ok(())
}

fn read_record(dir: &Path) -> Result<Value> {
    serde_json::from_slice(&fs::read(dir.join(BUILD_JSON))?)
        .map_err(|e| Error::Relocate(format!("{}: {e}", dir.display())))
}

/// Deletes a build. It first gets a temporary name, so that a stop in the
/// middle does not leave half a build.
pub fn remove(dir: &Path) -> Result<()> {
    let (Some(parent), Some(name)) = (dir.parent(), dir.file_name()) else {
        return Err(Error::BadCatalog("not a build folder".into()));
    };
    if !dir.is_dir() {
        return Ok(());
    }
    let tmp = temporary(parent, &name.to_string_lossy());
    // On Windows this fails while a program of the build runs, and for a moment
    // after it stopped.
    rename(dir, &tmp, REMOVE_WAIT).map_err(|e| Error::InUse(e.to_string()))?;
    fs::remove_dir_all(&tmp)?;
    Ok(())
}

/// Deletes what a stopped install or removal left: temporary folders, folders
/// without `build.json` (architecture.md 5.3 step 6) and old downloads. Run it before
/// anything else uses the folders.
pub fn clean(paths: &Paths) {
    for pkg in entries(&paths.builds) {
        for dir in entries(&pkg) {
            let temporary = dir
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with(TMP));
            if dir.is_dir() && (temporary || !dir.join(BUILD_JSON).is_file()) {
                log(&dir, fs::remove_dir_all(&dir));
            }
        }
    }
    for file in entries(&paths.downloads) {
        let age = fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok());
        if age.is_some_and(|a| a > KEEP_DOWNLOADS) {
            let remove = if file.is_dir() {
                fs::remove_dir_all(&file)
            } else {
                fs::remove_file(&file)
            };
            log(&file, remove);
        }
    }
}

fn log(path: &Path, removed: io::Result<()>) {
    match removed {
        Ok(()) => eprintln!("catalog: removed {}", path.display()),
        Err(e) => eprintln!("catalog: cannot remove {}: {e}", path.display()),
    }
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .collect()
}

fn temporary(parent: &Path, name: &str) -> PathBuf {
    let random = OffsetDateTime::now_utc().unix_timestamp_nanos() as u64;
    parent.join(format!("{TMP}{name}-{random:x}"))
}

/// Renames a folder. Tries again during `wait` if the system refuses.
fn rename(from: &Path, to: &Path, wait: Duration) -> io::Result<()> {
    let end = Instant::now() + wait;
    loop {
        match fs::rename(from, to) {
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied && Instant::now() < end => {
                thread::sleep(Duration::from_millis(200));
            }
            result => return result,
        }
    }
}
