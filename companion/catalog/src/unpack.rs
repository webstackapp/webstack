//! Unpack archives with our own code (catalog.md 5, architecture.md 5.3).
//!
//! Rules: no absolute paths, no `..` parts, no device or FIFO
//! files, and a symlink only when its target is relative and stays inside the
//! build folder. A hard link becomes a copy, and only of a file that came
//! before it in the same archive. Executable bits come from the archive.

use crate::model::Format;
use crate::{Error, Result};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

/// Gets the number of bytes after each write. An error stops the work.
pub type OnBytes<'a> = &'a mut dyn FnMut(u64) -> Result<()>;

/// The part of an archive that is necessary.
#[derive(Debug, Clone, Copy, Default)]
pub struct Part<'a> {
    /// The number of leading path parts to remove from each entry.
    pub strip: u32,
    /// Files and folders to leave out, as paths after `strip`. `*` stands for
    /// all characters, also `/`.
    pub exclude: &'a [String],
}

impl Part<'_> {
    /// The path of an entry in the build. `None`: do not unpack the entry.
    fn path(&self, raw: &str) -> Result<Option<Vec<String>>> {
        Ok(rel_parts(raw, self.strip)?.filter(|parts| {
            let path = parts.join("/");
            !self.exclude.iter().any(|p| excludes(p, &path))
        }))
    }
}

/// If the pattern names the path or a folder above it.
fn excludes(pattern: &str, path: &str) -> bool {
    match pattern.split_once('*') {
        None => path
            .strip_prefix(pattern)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/')),
        Some((start, pattern)) => path.strip_prefix(start).is_some_and(|rest| {
            rest.char_indices()
                .map(|(i, _)| i)
                .chain([rest.len()])
                .any(|i| excludes(pattern, &rest[i..]))
        }),
    }
}

/// Unpacks a part of `archive` into `root/target`. With [`Format::File`],
/// `archive` becomes the file `root/target`.
pub fn unpack(
    archive: &Path,
    format: Format,
    root: &Path,
    target: &str,
    part: Part,
    on_bytes: OnBytes,
) -> Result<()> {
    let target_parts = rel_parts(target, 0)?.unwrap_or_default();
    let base: Vec<String> = target_parts;
    if format == Format::File {
        if base.is_empty() {
            return Err(bad("a file has no name"));
        }
        let mut sink = Sink {
            root,
            base: &[],
            files: HashSet::new(),
            on_bytes,
        };
        return sink.file(&base, None, &mut File::open(archive)?);
    }
    fs::create_dir_all(join(root, &base))?;
    let mut sink = Sink {
        root,
        base: &base,
        files: HashSet::new(),
        on_bytes,
    };
    let file = File::open(archive)?;
    match format {
        Format::TarZst => unpack_tar(zstd::stream::read::Decoder::new(file)?, part, &mut sink)?,
        Format::TarXz => unpack_tar(liblzma::read::XzDecoder::new(file), part, &mut sink)?,
        Format::TarGz => unpack_tar(flate2::read::MultiGzDecoder::new(file), part, &mut sink)?,
        Format::Zip => unpack_zip(file, part, &mut sink)?,
        Format::File | Format::Unknown => return Err(bad("not an archive")),
    }
    Ok(())
}

fn bad(msg: impl Into<String>) -> Error {
    Error::BadArchive(msg.into())
}

/// Splits an archive path into safe parts and removes `strip` parts.
/// `None`: nothing is left after strip (skip the entry).
fn rel_parts(raw: &str, strip: u32) -> Result<Option<Vec<String>>> {
    let norm = raw.replace('\\', "/");
    if norm.starts_with('/') || Path::new(&norm).has_root() || norm.as_bytes().get(1) == Some(&b':')
    {
        return Err(bad(format!("absolute path: {raw}")));
    }
    let mut parts = Vec::new();
    for p in norm.split('/') {
        match p {
            "" | "." => {}
            ".." => return Err(bad(format!("path with '..': {raw}"))),
            p if p.contains(':') || p.contains('\0') => {
                return Err(bad(format!("bad file name: {raw}")));
            }
            p => parts.push(p.to_string()),
        }
    }
    let strip = strip as usize;
    if parts.len() <= strip {
        return Ok(None);
    }
    Ok(Some(parts.split_off(strip)))
}

fn join(root: &Path, parts: &[String]) -> PathBuf {
    let mut p = root.to_path_buf();
    p.extend(parts);
    p
}

/// A symlink at `link` (parts relative to the build root) may point to
/// `target` only if `target` is relative and stays inside the root.
fn check_symlink(link: &[String], target: &str) -> Result<()> {
    let t = Path::new(target);
    if target.is_empty() || t.is_absolute() || t.has_root() || target.starts_with('/') {
        return Err(bad(format!(
            "absolute symlink: {} -> {target}",
            link.join("/")
        )));
    }
    let mut stack: Vec<&str> = link[..link.len() - 1].iter().map(String::as_str).collect();
    for c in t.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(bad(format!(
                        "symlink leaves the build folder: {} -> {target}",
                        link.join("/")
                    )));
                }
            }
            Component::Normal(s) => stack.push(s.to_str().unwrap_or("")),
            _ => return Err(bad(format!("bad symlink: {} -> {target}", link.join("/")))),
        }
    }
    Ok(())
}

struct Sink<'a> {
    root: &'a Path,
    base: &'a [String],
    /// The regular files that this archive has unpacked.
    files: HashSet<Vec<String>>,
    on_bytes: OnBytes<'a>,
}

impl Sink<'_> {
    fn full(&self, rel: &[String]) -> PathBuf {
        let mut p = join(self.root, self.base);
        p.extend(rel);
        p
    }

    /// Removes a file or link that is in the way. A directory stays.
    fn clear(&self, path: &Path) -> Result<()> {
        if let Ok(m) = fs::symlink_metadata(path) {
            if m.is_dir() {
                return Err(bad(format!("a folder is in the way: {}", path.display())));
            }
            fs::remove_file(path)?;
        }
        Ok(())
    }

    fn dir(&mut self, rel: &[String]) -> Result<()> {
        fs::create_dir_all(self.full(rel))?;
        Ok(())
    }

    fn file(&mut self, rel: &[String], mode: Option<u32>, data: &mut dyn Read) -> Result<()> {
        let path = self.full(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        self.clear(&path)?;
        let mut f = File::create(&path)?;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = data.read(&mut buf)?;
            if n == 0 {
                break;
            }
            f.write_all(&buf[..n])?;
            (self.on_bytes)(n as u64)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let exec = mode.unwrap_or(0o644) & 0o111;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644 | exec))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        self.files.insert(rel.to_vec());
        Ok(())
    }

    /// A hard link in the archive.
    fn copy(&mut self, rel: &[String], from: &[String]) -> Result<()> {
        let source = self.full(from);
        let known = rel != from && self.files.contains(from);
        // A link can be at this path now, if the system ignores the case of names.
        if !known || !fs::symlink_metadata(&source)?.is_file() {
            return Err(bad(format!(
                "hard link to a file that is not before it in the archive: {} -> {}",
                rel.join("/"),
                from.join("/")
            )));
        }
        let mut data = File::open(&source)?;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            Some(data.metadata()?.permissions().mode())
        };
        #[cfg(not(unix))]
        let mode = None;
        self.file(rel, mode, &mut data)
    }

    fn symlink(&mut self, rel: &[String], target: &str) -> Result<()> {
        let mut link = self.base.to_vec();
        link.extend_from_slice(rel);
        check_symlink(&link, target)?;
        let path = self.full(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        self.clear(&path)?;
        self.files.remove(rel);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &path)?;
        #[cfg(not(unix))]
        return Err(bad(format!(
            "symlinks are not supported on this platform: {}",
            rel.join("/")
        )));
        #[cfg(unix)]
        Ok(())
    }
}

fn unpack_tar(reader: impl Read, part: Part, sink: &mut Sink) -> Result<()> {
    use tar::EntryType;
    let mut ar = tar::Archive::new(reader);
    for entry in ar.entries().map_err(|e| bad(e.to_string()))? {
        let mut entry = entry.map_err(|e| bad(e.to_string()))?;
        let kind = entry.header().entry_type();
        if matches!(
            kind,
            EntryType::XGlobalHeader
                | EntryType::XHeader
                | EntryType::GNULongName
                | EntryType::GNULongLink
        ) {
            continue;
        }
        let raw = String::from_utf8(entry.path_bytes().into_owned())
            .map_err(|_| bad("file name is not UTF-8"))?;
        let Some(rel) = part.path(&raw)? else {
            continue;
        };
        match kind {
            EntryType::Directory => sink.dir(&rel)?,
            EntryType::Regular | EntryType::Continuous => {
                let mode = entry.header().mode().ok();
                sink.file(&rel, mode, &mut entry)?
            }
            EntryType::Symlink => {
                let target = entry
                    .link_name_bytes()
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .ok_or_else(|| bad(format!("symlink with no target: {raw}")))?;
                sink.symlink(&rel, &target)?
            }
            EntryType::Link => {
                let target = entry
                    .link_name_bytes()
                    .and_then(|b| String::from_utf8(b.into_owned()).ok())
                    .ok_or_else(|| bad(format!("hard link with no target: {raw}")))?;
                let from = rel_parts(&target, part.strip)?
                    .ok_or_else(|| bad(format!("bad hard link: {raw} -> {target}")))?;
                sink.copy(&rel, &from)?
            }
            other => return Err(bad(format!("entry type {other:?} not allowed: {raw}"))),
        }
    }
    Ok(())
}

fn unpack_zip(file: File, part: Part, sink: &mut Sink) -> Result<()> {
    let mut zip = zip::ZipArchive::new(file).map_err(|e| bad(e.to_string()))?;
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| bad(e.to_string()))?;
        let raw = f.name().map_err(|e| bad(e.to_string()))?.into_owned();
        let Some(rel) = part.path(&raw)? else {
            continue;
        };
        let mode = f.unix_mode();
        if f.is_symlink() {
            let mut target = String::new();
            f.read_to_string(&mut target)
                .map_err(|e| bad(e.to_string()))?;
            sink.symlink(&rel, &target)?;
        } else if f.is_dir() {
            sink.dir(&rel)?;
        } else if let Some(m) = mode
            && m & 0o170000 != 0
            && m & 0o170000 != 0o100000
        {
            return Err(bad(format!("entry type {m:o} not allowed: {raw}")));
        } else {
            sink.file(&rel, mode, &mut f)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parts_and_strip() {
        assert_eq!(
            rel_parts("pkg-1.0/bin/php", 1).unwrap(),
            Some(v(&["bin", "php"]))
        );
        assert_eq!(rel_parts("./a//b/", 0).unwrap(), Some(v(&["a", "b"])));
        assert_eq!(rel_parts("pkg-1.0/", 1).unwrap(), None);
        assert!(rel_parts("/etc/passwd", 0).is_err());
        assert!(rel_parts("a/../../x", 0).is_err());
        assert!(rel_parts("C:/x", 0).is_err());
        assert!(rel_parts("a\\..\\x", 0).is_err());
    }

    #[test]
    fn exclude_patterns() {
        for (pattern, path, expected) in [
            ("docs", "docs", true),
            ("docs", "docs/a/b", true),
            ("docs", "docs2", false),
            ("docs", "share/docs", false),
            ("*.a", "lib/libx.a", true),
            ("*.a", "lib/libx.so", false),
            ("lib/plugin/auth_*", "lib/plugin/auth_ldap.so", true),
            ("bin/*-debug", "bin/mysqld-debug", true),
            ("bin/*-debug", "bin/mysqld-debug/x", true),
            ("bin/*-debug", "bin/mysqld-debug2", false),
        ] {
            assert_eq!(excludes(pattern, path), expected, "{pattern} {path}");
        }
    }

    #[test]
    fn symlink_rule() {
        let link = v(&["opt", "php", "bin"]);
        assert!(check_symlink(&link, "../../Cellar/php/8.3/bin").is_ok());
        assert!(check_symlink(&link, "../../../outside").is_err());
        assert!(check_symlink(&link, "/usr/bin").is_err());
        assert!(check_symlink(&v(&["a"]), "b/../c").is_ok());
        assert!(check_symlink(&v(&["a"]), "b/../../c").is_err());
    }
}
