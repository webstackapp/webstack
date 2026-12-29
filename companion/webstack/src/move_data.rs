//! Copies the data folder to its new place (architecture.md
//! 3.1). The app then uses the copy, and deletes the old folder with
//! `webstack delete-data`. So a stop at any time loses nothing.
//!
//! The progress and the error go to stdout as JSON lines. The end of stdin
//! stops the copy.

use crate::uninstall::{DATA, delete_own};
use serde_json::{Value, json};
use std::fs::{self, File, FileType, Metadata};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use webstack_catalog::install;

/// The app makes this file in the new folder. Without it, the folder is not
/// the correct one, for example because its disk is not connected.
const MARK: &str = ".webstack-move";
/// The app makes these again, or does not need them.
const NOT_COPIED: [&str; 5] = [
    "downloads",
    "shims",
    "shim-index.json",
    "settings.json",
    "settings.json.tmp",
];
/// What the app cannot make again. It must be on the disk before the old
/// folder goes.
const USER_DATA: [&str; 6] = ["data", "config", "projects", "instances", "ca", "certs"];
/// Between two parts of a large file, the copy can stop.
const PART: u64 = 32 * 1024 * 1024;
/// A small file needs time too, so it counts as more than its bytes.
const PER_FILE: u64 = 16 * 1024;
const LAST_COPY_LIMIT: Duration = Duration::from_secs(20);
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
/// A larger file is not a config file.
const MAX_CONFIG: u64 = 4 * 1024 * 1024;

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, PartialEq)]
pub enum Error {
    Cancelled,
    Failed(String),
}

fn failed(what: &str, path: &Path) -> impl Fn(io::Error) -> Error {
    move |e| Error::Failed(format!("Webstack cannot {what} {}. {e}", path.display()))
}

/// The role of the companion. Returns the exit code: 0 for a complete copy, 3
/// if the app stopped it.
pub fn run(from: &Path, to: &Path) -> u8 {
    let cancel: &'static AtomicBool = Box::leak(Box::default());
    std::thread::spawn(|| {
        let _ = io::copy(&mut io::stdin(), &mut io::sink());
        cancel.store(true, Ordering::Relaxed);
    });
    let mut last = None;
    let result = copy(from, to, cancel, &mut |done, total| {
        let percent = (done * 100).checked_div(total).unwrap_or(0);
        let last_time = last.filter(|_| percent < 100);
        if last_time.is_some_and(|(_, time): (u64, Instant)| time.elapsed() < PROGRESS_EVERY)
            || last.is_some_and(|(before, _)| before == percent)
        {
            return;
        }
        last = Some((percent, Instant::now()));
        say(&json!({ "percent": percent }));
    });
    match result {
        Ok(()) => 0,
        Err(Error::Cancelled) => 3,
        Err(Error::Failed(message)) => {
            say(&json!({ "error": message }));
            1
        }
    }
}

/// Deletes the copy. The app does not use it, and the user wants the old folder.
pub fn run_clear(to: &Path) -> u8 {
    let clear = || {
        let _lock = lock(&to.join(MARK))?;
        clear(to)?;
        match fs::remove_file(to.join("settings.json")) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(failed("delete a file in", to)(e)),
            _ => Ok(()),
        }
    };
    match clear() {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("webstack: {e:?}");
            1
        }
    }
}

/// Without the app, the end of stdin stops the copy, so an error here is not
/// important.
fn say(message: &Value) {
    let mut out = io::stdout();
    let _ = writeln!(out, "{message}").and_then(|()| out.flush());
}

/// Makes a complete copy, or leaves the new folder as it was.
fn copy(
    from: &Path,
    to: &Path,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<()> {
    check(from, to)?;
    // It opens again when this process ends.
    let _lock = lock(&to.join(MARK))?;
    webstack_supervisor::end_last_run(from);
    // A part of an earlier copy.
    clear(to)?;
    let _ = fs::remove_file(to.join("settings.json"));
    let mut copy = Copy {
        from,
        to,
        paths: Paths::new(from, to),
        cancel,
        progress,
        done: 0,
        total: 0,
    };
    let result = copy.all();
    if result.is_err() {
        let _ = clear(to);
    }
    result
}

fn check(from: &Path, to: &Path) -> Result<()> {
    if !from.join("settings.json").is_file() {
        let from = from.display();
        return Err(Error::Failed(format!(
            "Webstack does not find its data folder {from}. If it is on an external disk, connect the disk."
        )));
    }
    if !to.join(MARK).is_file() {
        let to = to.display();
        return Err(Error::Failed(format!(
            "Webstack does not find the new folder {to}. If it is on an external disk, connect the disk."
        )));
    }
    let real = |path: &Path| path.canonicalize().map_err(failed("open the folder", path));
    let (from, to) = (real(from)?, real(to)?);
    if from.starts_with(&to) || to.starts_with(&from) {
        return Err(Error::Failed("One folder is in the other one.".into()));
    }
    Ok(())
}

/// After a crash of the app, the last copy can still delete its files.
fn lock(mark: &Path) -> Result<File> {
    let file = File::options().write(true).open(mark);
    let file = file.map_err(failed("open", mark))?;
    let end = Instant::now() + LAST_COPY_LIMIT;
    while let Err(e) = file.try_lock() {
        if Instant::now() > end {
            return Err(failed("lock", mark)(e.into()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(file)
}

fn clear(to: &Path) -> Result<()> {
    let mut problem = None;
    delete_own(to, &mut |e| problem = Some(e));
    match problem {
        Some(e) => Err(failed("delete a part of an earlier copy in", to)(e)),
        None => Ok(()),
    }
}

/// How to handle the files of a folder.
#[derive(Clone, Copy)]
struct Kind {
    user_data: bool,
    /// Text files can have the path of the data folder.
    config: bool,
}

struct Copy<'a> {
    from: &'a Path,
    to: &'a Path,
    paths: Paths,
    cancel: &'a AtomicBool,
    progress: &'a mut dyn FnMut(u64, u64),
    done: u64,
    total: u64,
}

impl Copy<'_> {
    fn all(&mut self) -> Result<()> {
        // `projects` is not in the list of the uninstaller.
        let names: Vec<&str> = DATA
            .into_iter()
            .chain(["projects"])
            .filter(|n| !NOT_COPIED.contains(n))
            .collect();
        for name in &names {
            self.count(Path::new(name))?;
        }
        (self.progress)(0, self.total);
        for name in &names {
            let kind = Kind {
                user_data: USER_DATA.contains(name),
                config: *name == "config",
            };
            self.entry(Path::new(name), kind)?;
        }
        self.builds()?;
        flush(self.to).map_err(failed("write to the disk of", self.to))?;
        // The last file: a folder without it is not a data folder.
        let kind = Kind {
            user_data: true,
            config: false,
        };
        self.entry(Path::new("settings.json"), kind)?;
        (self.progress)(self.total, self.total);
        Ok(())
    }

    fn stop(&self) -> Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        Ok(())
    }

    fn count(&mut self, path: &Path) -> Result<()> {
        self.stop()?;
        let Some(meta) = self.meta(path)? else {
            return Ok(());
        };
        if meta.is_dir() {
            for name in self.list(path)? {
                self.count(&path.join(name))?;
            }
        } else {
            self.total += meta.len() + PER_FILE;
        }
        Ok(())
    }

    /// None: the file does not exist, or the copy does not need it.
    fn meta(&self, path: &Path) -> Result<Option<Metadata>> {
        let source = self.from.join(path);
        let meta = match fs::symlink_metadata(&source) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(failed("read", &source)(e)),
        };
        Ok((is_plain(meta.file_type()) && !self.leaves(path, &meta)).then_some(meta))
    }

    fn leaves(&self, path: &Path, meta: &Metadata) -> bool {
        let parts: Vec<_> = path.iter().map(|p| p.to_string_lossy()).collect();
        let name = parts.last().map_or("", |n| n);
        let extension = path.extension().unwrap_or_default();
        match parts.first().map(|p| p.as_ref()) {
            // The user can have a project in this folder (`delete-data`).
            Some("projects") => parts.len() == 2 && (meta.is_dir() || extension != "json"),
            Some("run") => {
                extension == "pid"
                    || name == "supervisor.json"
                    || (meta.is_dir() && ["tmp", "terminal"].contains(&name))
            }
            Some("builds") if parts.len() == 3 => {
                name.starts_with('.') || !install::can_move(&self.from.join(path))
            }
            _ => false,
        }
    }

    fn list(&self, path: &Path) -> Result<Vec<std::ffi::OsString>> {
        let source = self.from.join(path);
        fs::read_dir(&source)
            .and_then(|list| list.map(|e| Ok(e?.file_name())).collect())
            .map_err(failed("read", &source))
    }

    fn entry(&mut self, path: &Path, kind: Kind) -> Result<()> {
        self.stop()?;
        let Some(meta) = self.meta(path)? else {
            return Ok(());
        };
        let (source, target) = (self.from.join(path), self.to.join(path));
        if meta.is_dir() {
            make_folder(&target).map_err(failed("make the folder", &target))?;
            for name in self.list(path)? {
                let binary = path.starts_with("config/projects") && name == "extensions";
                let kind = Kind {
                    config: kind.config && !binary,
                    ..kind
                };
                self.entry(&path.join(name), kind)?;
            }
            // The last step, because a folder can forbid new files.
            return fs::set_permissions(&target, meta.permissions())
                .map_err(failed("change the access rights of", &target));
        }
        let start = self.done;
        if meta.is_symlink() {
            self.link(&source, &target)
                .map_err(failed("copy the link", &source))?;
        } else if let Some(text) = self.new_text(path, &source, &meta, kind) {
            write_file(&target, &text, &meta).map_err(failed("write", &target))?;
        } else {
            self.file(&source, &target, &meta, kind.user_data)?;
        }
        self.done = start + meta.len() + PER_FILE;
        (self.progress)(self.done, self.total);
        Ok(())
    }

    /// A config file with the new path. None: nothing changes.
    fn new_text(&self, path: &Path, source: &Path, meta: &Metadata, kind: Kind) -> Option<Vec<u8>> {
        // A database can have config files in the folder of its data.
        let config = |p: &Path| {
            p.extension()
                .is_some_and(|e| ["conf", "cnf"].iter().any(|c| e == *c))
        };
        let of_database = path.starts_with("data") && path.iter().count() == 3 && config(path);
        if !(kind.config || of_database) || meta.len() > MAX_CONFIG {
            return None;
        }
        // The usual copy shows the error.
        let text = fs::read(source).ok()?;
        self.paths.replace(&text)
    }

    fn file(&mut self, source: &Path, target: &Path, meta: &Metadata, sync: bool) -> Result<()> {
        if clone_file(source, target) {
            return Ok(());
        }
        let read = failed("copy", source);
        let mut from = File::open(source).map_err(&read)?;
        let mut to = File::options()
            .write(true)
            .create_new(true)
            .open(target)
            .map_err(failed("make", target))?;
        let mut size = 0;
        loop {
            // On Linux, this lets the disk share the blocks if it can.
            let n = io::copy(&mut (&mut from).take(PART), &mut to).map_err(&read)?;
            if n == 0 {
                break;
            }
            size += n;
            self.stop()?;
            (self.progress)(self.done + size, self.total);
        }
        if size != meta.len() {
            let source = source.display();
            return Err(Error::Failed(format!(
                "The file {source} changed during the copy. Close the programs that use it."
            )));
        }
        finish(&to, meta, sync).map_err(failed("write", target))
    }

    fn link(&self, source: &Path, target: &Path) -> io::Result<()> {
        let to = fs::read_link(source)?;
        let to = match to.strip_prefix(self.from) {
            Ok(rest) => self.to.join(rest),
            Err(_) => to,
        };
        make_link(&to, target, source)
    }

    /// Some builds have their path in their files.
    fn builds(&self) -> Result<()> {
        let folders = |dir: &Path| -> Vec<PathBuf> {
            let entries = fs::read_dir(dir).into_iter().flatten().flatten();
            entries.map(|e| e.path()).collect()
        };
        for dir in folders(&self.to.join("builds"))
            .iter()
            .flat_map(|p| folders(p))
        {
            if dir.join(install::BUILD_JSON).is_file() {
                install::moved(&dir).map_err(|e| {
                    Error::Failed(format!("Webstack cannot move {}. {e}", dir.display()))
                })?;
            }
        }
        Ok(())
    }
}

/// Not a socket or a pipe.
fn is_plain(t: FileType) -> bool {
    t.is_dir() || t.is_file() || t.is_symlink()
}

#[cfg(unix)]
fn make_folder(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(path)
}

/// The rights come from the data folder.
#[cfg(windows)]
fn make_folder(path: &Path) -> io::Result<()> {
    fs::create_dir(path)
}

fn write_file(target: &Path, text: &[u8], meta: &Metadata) -> io::Result<()> {
    let mut file = File::options().write(true).create_new(true).open(target)?;
    file.write_all(text)?;
    finish(&file, meta, true)
}

fn finish(file: &File, meta: &Metadata, sync: bool) -> io::Result<()> {
    if let Ok(time) = meta.modified() {
        file.set_modified(time)?;
    }
    file.set_permissions(meta.permissions())?;
    if sync {
        file.sync_all()?;
    }
    Ok(())
}

/// A clone needs no time and no space.
#[cfg(target_os = "macos")]
fn clone_file(source: &Path, target: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    /// From `sys/clonefile.h`: the function does not follow a link.
    const CLONE_NOFOLLOW: u32 = 1;
    let text = |path: &Path| CString::new(path.as_os_str().as_bytes());
    let (Ok(source), Ok(target)) = (text(source), text(target)) else {
        return false;
    };
    // SAFETY: both texts end with NUL.
    unsafe { libc::clonefile(source.as_ptr(), target.as_ptr(), CLONE_NOFOLLOW) == 0 }
}

#[cfg(not(target_os = "macos"))]
fn clone_file(_source: &Path, _target: &Path) -> bool {
    false
}

#[cfg(unix)]
fn make_link(to: &Path, link: &Path, _old: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(to, link)
}

/// Windows permits symbolic links only to some users. npm makes junctions,
/// which each user can make.
#[cfg(windows)]
fn make_link(to: &Path, link: &Path, old: &Path) -> io::Result<()> {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    use std::os::windows::process::CommandExt;
    if !old.is_dir() {
        return match symlink_file(to, link) {
            // The target of the old link does not exist.
            Err(_) if !old.exists() => Ok(()),
            result => result,
        };
    }
    if symlink_dir(to, link).is_ok() {
        return Ok(());
    }
    let status = std::process::Command::new("cmd.exe")
        .raw_arg(format!(
            "/d /c mklink /j \"{}\" \"{}\"",
            link.display(),
            to.display()
        ))
        .stdout(std::process::Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("mklink failed"))
    }
}

/// Writes all files to the disk.
#[cfg(target_os = "linux")]
fn flush(to: &Path) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let dir = File::open(to)?;
    // SAFETY: the file is open.
    match unsafe { libc::syncfs(dir.as_raw_fd()) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// The files of the user are already there, and a build can be installed again.
#[cfg(target_os = "macos")]
fn flush(_to: &Path) -> io::Result<()> {
    // SAFETY: a plain syscall.
    unsafe { libc::sync() };
    Ok(())
}

#[cfg(windows)]
fn flush(_to: &Path) -> io::Result<()> {
    Ok(())
}

/// The path of the data folder in config files.
struct Paths {
    /// The old and the new path, with each separator that a file can have.
    forms: Vec<(Vec<u8>, Vec<u8>)>,
}

impl Paths {
    fn new(from: &Path, to: &Path) -> Self {
        let form = |change: &dyn Fn(String) -> String| {
            let text = |p: &Path| change(p.to_string_lossy().into_owned()).into_bytes();
            (text(from), text(to))
        };
        let mut forms = vec![form(&|p| p)];
        if cfg!(windows) {
            forms.push(form(&|p| p.replace('\\', "/")));
            forms.push(form(&|p| p.replace('\\', "\\\\")));
        }
        Self { forms }
    }

    /// Replaces the old path where a file or folder of Webstack follows. The
    /// folder can also have files of the user, which do not move.
    fn replace(&self, text: &[u8]) -> Option<Vec<u8>> {
        if text.contains(&0) {
            return None;
        }
        let mut out = Vec::with_capacity(text.len());
        let mut pos = 0;
        let mut changed = false;
        while pos < text.len() {
            let found = self
                .forms
                .iter()
                .find(|(old, _)| starts(&text[pos..], old) && follows(&text[pos + old.len()..]));
            // `/mnt/data/webstack` also has the text `/data/webstack`.
            match found.filter(|_| pos == 0 || !in_name(text[pos - 1])) {
                Some((old, new)) => {
                    out.extend_from_slice(new);
                    pos += old.len();
                    changed = true;
                }
                None => {
                    out.push(text[pos]);
                    pos += 1;
                }
            }
        }
        changed.then_some(out)
    }
}

fn starts(text: &[u8], old: &[u8]) -> bool {
    text.get(..old.len()).is_some_and(|t| {
        if cfg!(windows) {
            t.eq_ignore_ascii_case(old)
        } else {
            t == old
        }
    })
}

/// A separator and a name of the data folder.
fn follows(text: &[u8]) -> bool {
    let separators: &[u8] = if cfg!(windows) { b"/\\" } else { b"/" };
    let name = text
        .iter()
        .position(|b| !separators.contains(b))
        .unwrap_or(text.len());
    name > 0
        && DATA.iter().any(|own| {
            starts(&text[name..], own.as_bytes())
                && !text
                    .get(name + own.len())
                    .is_some_and(|b| in_name(*b) || *b == b'.')
        })
}

fn in_name(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'~' | b'}') || !b.is_ascii()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn replaces_only_the_paths_of_webstack() {
        let paths = Paths::new(Path::new("/data/ws"), Path::new("/new disk/ws"));
        let replace = |t: &str| {
            let out = paths.replace(t.as_bytes());
            out.map(|o| String::from_utf8(o).unwrap())
        };
        assert_eq!(
            replace("include \"/data/ws/config/a.conf\";\nroot /data/ws//logs;").unwrap(),
            "include \"/new disk/ws/config/a.conf\";\nroot /new disk/ws//logs;"
        );
        for other in [
            "root /data/ws/projects/shop;",
            "root /data/ws/data-old;",
            "root /data/ws2/data;",
            "root /mnt/data/ws/data;",
            "/data/ws/config\0",
            "/data/ws",
            "",
        ] {
            assert_eq!(replace(other), None, "{other}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn replaces_each_form_of_a_path() {
        let paths = Paths::new(Path::new(r"C:\Webstack"), Path::new(r"D:\a b\Webstack"));
        for (text, new) in [
            (r"x=C:\Webstack\data\a", r"x=D:\a b\Webstack\data\a"),
            (r"x=c:/webstack/data", r"x=D:/a b/Webstack/data"),
            (r"C:\\Webstack\\logs", r"D:\\a b\\Webstack\\logs"),
        ] {
            assert_eq!(paths.replace(text.as_bytes()).unwrap(), new.as_bytes());
        }
        assert_eq!(paths.replace(br"C:\Webstack\projects\a"), None);
    }
}
