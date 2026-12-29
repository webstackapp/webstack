//! Folders and `PATH`.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

#[cfg(windows)]
const SEPARATOR: &str = ";";
#[cfg(not(windows))]
const SEPARATOR: &str = ":";

/// The folder is the root, or is in it.
pub fn contains(root: &Path, folder: &Path) -> bool {
    #[cfg(windows)]
    {
        // Windows ignores the case. `canonicalize` adds the prefix.
        let form = |p: &Path| {
            let text = p.to_string_lossy().to_lowercase();
            PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
        };
        form(folder).starts_with(form(root))
    }
    #[cfg(not(windows))]
    folder.starts_with(root)
}

/// `PATH` with the folders at its start. A program that a shim started has
/// them already.
pub fn with_path(folders: &[String], path: Option<OsString>) -> OsString {
    let path = path.unwrap_or_default();
    let mut own = std::env::split_paths(&path);
    if folders
        .iter()
        .all(|f| own.next().as_deref() == Some(Path::new(f)))
    {
        return path;
    }
    let mut result = OsString::from(folders.join(SEPARATOR));
    if !path.is_empty() {
        result.push(SEPARATOR);
        result.push(path);
    }
    result
}

/// The next program with this name after the folder of the shims. If the
/// folder is not on `PATH`, the first one.
pub fn next_on_path(name: &str, shims: &Path) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    find(name, shims, &path, &extensions())
}

fn find(name: &str, shims: &Path, path: &OsStr, extensions: &[String]) -> Option<PathBuf> {
    let folders: Vec<PathBuf> = std::env::split_paths(path).collect();
    let after = folders.iter().rposition(|f| same(f, shims));
    search(name, &folders[after.map_or(0, |i| i + 1)..], extensions)
}

/// The programs in the folders before the one of the shims. A terminal starts
/// them in place of the shims. If `path` does not have the folder, all folders
/// are before it.
pub fn before_shims<'a>(
    names: &'a [String],
    shims: &Path,
    path: &OsStr,
) -> Vec<(&'a str, PathBuf)> {
    let folders: Vec<PathBuf> = std::env::split_paths(path).collect();
    let end = folders.iter().position(|f| same(f, shims));
    let before = &folders[..end.unwrap_or(folders.len())];
    let extensions = extensions();
    let first = |name: &str| search(name, before, &extensions);
    names
        .iter()
        .filter_map(|name| Some((name.as_str(), first(name)?)))
        .collect()
}

/// Also if one of them is a link, or has the other case on Windows.
pub fn same(a: &Path, b: &Path) -> bool {
    (contains(a, b) && contains(b, a))
        || a.canonicalize()
            .is_ok_and(|a| b.canonicalize().is_ok_and(|b| a == b))
}

fn search(name: &str, folders: &[PathBuf], extensions: &[String]) -> Option<PathBuf> {
    folders
        .iter()
        // A relative folder would start a program of the current folder.
        .filter(|f| f.is_absolute())
        .flat_map(|f| extensions.iter().map(move |e| f.join(format!("{name}{e}"))))
        .find(|p| is_program(p))
}

#[cfg(not(windows))]
fn extensions() -> Vec<String> {
    vec![String::new()]
}

#[cfg(windows)]
fn extensions() -> Vec<String> {
    let list = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    // This program can start only these.
    let known = [".com", ".exe", ".bat", ".cmd"];
    list.split(';')
        .map(str::to_lowercase)
        .filter(|e| known.contains(&e.as_str()))
        .collect()
}

#[cfg(unix)]
fn is_program(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
fn is_program(path: &Path) -> bool {
    path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_folders_one_time() {
        let folders = ["/a b".to_string(), "/c".to_string()];
        let once = with_path(&folders, Some("/usr/bin".into()));
        let list: Vec<_> = std::env::split_paths(&once).collect();
        assert_eq!(list, ["/a b", "/c", "/usr/bin"].map(PathBuf::from));
        assert_eq!(with_path(&folders, Some(once.clone())), once);
        assert_eq!(with_path(&[], Some("/x".into())), "/x");
        assert_eq!(with_path(&folders[1..], None), "/c");
    }

    #[cfg(windows)]
    #[test]
    fn ignores_the_case() {
        let root = Path::new(r"C:\Sites\Shop");
        assert!(contains(root, Path::new(r"c:\sites\shop\src")));
        assert!(contains(root, Path::new(r"\\?\C:\Sites\Shop")));
        assert!(!contains(root, Path::new(r"C:\Sites\Shop2")));
    }

    #[cfg(unix)]
    #[test]
    fn finds_the_next_program() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let folder = |name: &str, mode: u32| {
            let folder = dir.path().join(name);
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(folder.join("php"), "").unwrap();
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(folder.join("php"), mode).unwrap();
            folder
        };
        let [first, shims, no_program, last] = [
            ("first", 0o755),
            ("shims", 0o755),
            ("no", 0o644),
            ("last", 0o755),
        ]
        .map(|(name, mode)| folder(name, mode));
        let next = |folders: &[&Path]| {
            let path = std::env::join_paths(folders).unwrap();
            find("php", &shims, &path, &extensions())
        };
        let all = [&first, &shims, &no_program, Path::new("last"), &last].map(|p| p as &Path);
        assert_eq!(next(&all), Some(last.join("php")));
        assert_eq!(next(&[&first, &last]), Some(first.join("php")));
        assert_eq!(next(&[&shims, &last, &shims]), None);
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&shims, &link).unwrap();
        assert_eq!(next(&[&link, &last]), Some(last.join("php")));
    }
}
