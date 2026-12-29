//! The lines of Webstack in the profile of a shell. They are the last ones,
//! because version managers such as nvm also change `PATH` there.

use crate::Folders;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

const BEGIN: &str = "# >>> webstack >>>";
const END: &str = "# <<< webstack <<<";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Syntax {
    /// zsh and bash.
    Posix,
    Fish,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
    pub file: PathBuf,
    pub syntax: Syntax,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lines {
    None,
    /// The lines are right, and nothing is after them.
    Last,
    /// The lines are right.
    NotLast,
    /// For example, the lines are for a different data folder.
    Different,
}

impl Profile {
    pub fn read(&self, folders: &Folders) -> Result<Lines, String> {
        let text = self.text()?.unwrap_or_default();
        Ok(match split(&text).map_err(|why| self.error(why))? {
            Parts { own: None, .. } => Lines::None,
            Parts { own: Some(own), .. } if own != block(self.syntax, folders) => Lines::Different,
            Parts { after, .. } if after.trim().is_empty() => Lines::Last,
            _ => Lines::NotLast,
        })
    }

    /// Writes the lines at the end. If they are there already, they move.
    pub fn install(&self, folders: &Folders) -> Result<(), String> {
        if self.read(folders)? == Lines::Last {
            return Ok(());
        }
        let mut text = self.without()?.unwrap_or_default();
        if !text.is_empty() {
            text.push_str(if text.ends_with('\n') { "\n" } else { "\n\n" });
        }
        text.push_str(&block(self.syntax, folders));
        self.write(&text)
    }

    pub fn remove(&self) -> Result<(), String> {
        match (self.text()?, self.without()?) {
            (Some(old), Some(new)) if old != new => self.write(&new),
            _ => Ok(()),
        }
    }

    /// None if there is no file.
    fn text(&self) -> Result<Option<String>, String> {
        match std::fs::read(&self.file) {
            // A change could damage a text with a different encoding.
            Ok(text) => String::from_utf8(text)
                .map(Some)
                .map_err(|_| self.error("it is not UTF-8 text")),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(self.error(&e.to_string())),
        }
    }

    fn without(&self) -> Result<Option<String>, String> {
        let Some(text) = self.text()? else {
            return Ok(None);
        };
        let Parts { before, own, after } = split(&text).map_err(|why| self.error(why))?;
        if own.is_none() {
            return Ok(Some(text));
        }
        // `install` puts one empty line before the lines.
        let before = before.strip_suffix("\n\n").map(|b| format!("{b}\n"));
        let before = before.unwrap_or_else(|| text[..text.find(BEGIN).unwrap_or(0)].into());
        Ok(Some(before + after))
    }

    /// The old file stays complete if something fails. The file can be a link
    /// into a folder with the settings of the user.
    fn write(&self, text: &str) -> Result<(), String> {
        let write = || -> std::io::Result<()> {
            if let Some(dir) = self.file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let file = self.file.canonicalize().unwrap_or(self.file.clone());
            let dir = file.parent().unwrap_or(Path::new("/"));
            let mut new = tempfile::Builder::new()
                .prefix(".webstack-")
                .tempfile_in(dir)?;
            new.write_all(text.as_bytes())?;
            let rights = match file.metadata() {
                Ok(m) => m.permissions(),
                Err(_) => std::os::unix::fs::PermissionsExt::from_mode(0o644),
            };
            new.as_file().set_permissions(rights)?;
            new.as_file().sync_all()?;
            new.persist(&file)?;
            Ok(())
        };
        write().map_err(|e| self.error(&e.to_string()))
    }

    fn error(&self, why: &str) -> String {
        format!("cannot change {}: {why}", self.file.display())
    }
}

struct Parts<'a> {
    before: &'a str,
    own: Option<&'a str>,
    after: &'a str,
}

fn split(text: &str) -> Result<Parts<'_>, &'static str> {
    let damaged =
        "the lines of Webstack are not complete. Delete them in an editor, then try again";
    match (text.find(BEGIN), text.find(END)) {
        (None, None) => Ok(Parts {
            before: text,
            own: None,
            after: "",
        }),
        (Some(begin), Some(end)) if begin < end && text.matches(BEGIN).count() == 1 => {
            let end = end + END.len();
            let end = end + usize::from(text[end..].starts_with('\n'));
            Ok(Parts {
                before: &text[..begin],
                own: Some(&text[begin..end]),
                after: &text[end..],
            })
        }
        _ => Err(damaged),
    }
}

/// A profile can also be on a computer without Webstack, so the lines look for
/// the folder first. A shell that starts in a shell does not add it again.
/// After the removal of a Linux package, the folder is still there.
fn block(syntax: Syntax, folders: &Folders) -> String {
    let [shims, npm] = [&folders.shims, &folders.npm].map(|f| quote(syntax, f));
    let app = folders.app.as_deref().map(|app| quote(syntax, app));
    let app = app.map_or_else(String::new, |app| match syntax {
        Syntax::Posix => format!(" && [ -x {app} ]"),
        Syntax::Fish => format!("; and test -x {app}"),
    });
    let lines = match syntax {
        Syntax::Posix => format!(
            "if [ -d {shims} ]{app}; then\n  case \"$PATH\" in\n    {shims}:*) ;;\n    *) export PATH={shims}:{npm}:\"$PATH\" ;;\n  esac\nfi"
        ),
        Syntax::Fish => format!(
            "if test -d {shims}{app}; and test \"$PATH[1]\" != {shims}\n  set -gx PATH {shims} {npm} $PATH\nend"
        ),
    };
    format!(
        "{BEGIN}\n# The commands of Webstack. To remove these lines, open System in Webstack.\n{lines}\n{END}\n"
    )
}

fn quote(syntax: Syntax, path: &Path) -> String {
    let path = path.to_string_lossy();
    match syntax {
        Syntax::Posix => format!("'{}'", path.replace('\'', r"'\''")),
        Syntax::Fish => format!("'{}'", path.replace('\\', r"\\").replace('\'', r"\'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn profile(dir: &Path) -> (Profile, Folders) {
        let file = dir.join("config/.zshrc");
        let syntax = Syntax::Posix;
        (
            Profile { file, syntax },
            Folders::new(&dir.join("it's data")),
        )
    }

    #[test]
    fn adds_and_removes_its_lines() {
        let dir = tempfile::tempdir().unwrap();
        let (p, folders) = profile(dir.path());
        fs::create_dir(dir.path().join("config")).unwrap();
        for text in ["", "a\n", "a\n\n", "a"] {
            fs::write(&p.file, text).unwrap();
            assert_eq!(p.read(&folders), Ok(Lines::None));
            p.install(&folders).unwrap();
            assert_eq!(p.read(&folders), Ok(Lines::Last));
            p.remove().unwrap();
            let end = if text == "a" { "a\n" } else { text };
            assert_eq!(fs::read_to_string(&p.file).unwrap(), end);
        }
    }

    #[test]
    fn moves_its_lines_to_the_end() {
        let dir = tempfile::tempdir().unwrap();
        let (p, folders) = profile(dir.path());
        p.install(&folders).unwrap();
        let own = fs::read_to_string(&p.file).unwrap();
        fs::write(&p.file, format!("a\n\n{own}nvm\n")).unwrap();
        assert_eq!(p.read(&folders), Ok(Lines::NotLast));
        p.install(&folders).unwrap();
        assert_eq!(
            fs::read_to_string(&p.file).unwrap(),
            format!("a\nnvm\n\n{own}")
        );
        let other = Folders::new(Path::new("/other"));
        assert_eq!(p.read(&other), Ok(Lines::Different));
        p.install(&other).unwrap();
        assert_eq!(p.read(&other), Ok(Lines::Last));
    }

    #[test]
    fn keeps_links_and_rights() {
        let dir = tempfile::tempdir().unwrap();
        let (p, folders) = profile(dir.path());
        fs::create_dir(dir.path().join("config")).unwrap();
        let real = dir.path().join("zshrc");
        fs::write(&real, "a\n").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&real, &p.file).unwrap();
        p.install(&folders).unwrap();
        assert!(p.file.symlink_metadata().unwrap().is_symlink());
        assert!(fs::read_to_string(&real).unwrap().ends_with("<<<\n"));
        assert_eq!(real.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn does_not_change_a_file_that_it_does_not_understand() {
        let dir = tempfile::tempdir().unwrap();
        let (p, folders) = profile(dir.path());
        fs::create_dir(dir.path().join("config")).unwrap();
        for text in [&b"a\xff\n"[..], BEGIN.as_bytes(), END.as_bytes()] {
            fs::write(&p.file, text).unwrap();
            assert!(p.install(&folders).is_err() && p.remove().is_err());
            assert_eq!(fs::read(&p.file).unwrap(), text);
        }
    }
}
