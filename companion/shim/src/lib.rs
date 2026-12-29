//! Shims (architecture.md 7).
//!
//! `<data>/shims/` has one entry for each command, for example `php`. Each
//! entry is this program. It reads `shim-index.json`, finds the project of the
//! current folder, and starts the version of the project. The app does not
//! need to run (CLI-14). A shim must be fast (NFR-3), so the core decides
//! everything that needs more than the current folder and `PATH`.

pub mod search;
#[cfg_attr(unix, path = "unix.rs")]
#[cfg_attr(windows, path = "windows.rs")]
mod start;

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use webstack_rpc::{ShimIndex, ShimProgram, ShimProject, ShimScope};

pub const INDEX: &str = "shim-index.json";

/// The exit code of a shell for a command that it does not find.
const NOT_FOUND: i32 = 127;

/// The programs for databases. Only a project selects their version. Must equal
/// `SHIM_GROUPS.database` in the app.
const DATABASE: [&str; 8] = [
    "mysql",
    "mysqldump",
    "mariadb",
    "mariadb-dump",
    "psql",
    "pg_dump",
    "pg_restore",
    "redis-cli",
];

/// Runs the command. On macOS and Linux it returns only after an error,
/// because the program replaces this process. Else the result is the exit code.
pub fn run(name: &str, args: &[OsString]) -> i32 {
    let result = own_folder().and_then(|shims| {
        let index = read_index(&shims)?;
        let folder = std::env::current_dir().ok();
        let place = Place::find(&index, folder.as_deref());
        let program = place.program(name, &shims)?;
        set_env(place.scope, program.settings());
        let code = start(&program, args);
        // On macOS and Linux, the program has replaced this process.
        #[cfg(windows)]
        if name == "npm" {
            remove_powershell_scripts(&shims.with_file_name("npm"));
        }
        code
    });
    result.unwrap_or_else(|e| {
        eprintln!("Webstack: {e}");
        NOT_FOUND
    })
}

/// For a global package, npm writes `x.cmd` and `x.ps1`. PowerShell prefers the
/// second one, and by default Windows blocks scripts.
#[cfg(any(windows, test))]
fn remove_powershell_scripts(folder: &Path) {
    for file in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = file.path();
        if path.extension() == Some(OsStr::new("ps1")) && path.with_extension("cmd").exists() {
            // The next run tries again.
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The folder of the shims. It is in the data folder.
fn own_folder() -> Result<PathBuf, Error> {
    let exe = std::env::current_exe().map_err(|e| Error::Other(e.to_string()))?;
    // On macOS and Linux, a shim is a link to a program in the same folder.
    #[cfg(unix)]
    let exe = exe.canonicalize().unwrap_or(exe);
    let folder = exe.parent().map(Path::to_path_buf);
    folder.ok_or_else(|| Error::Other("the shim has no folder".into()))
}

/// Without the file, for example after the user deleted the data, a shim only
/// starts the next program on `PATH`.
pub fn read_index(shims: &Path) -> Result<ShimIndex, Error> {
    let file = shims.parent().unwrap_or(shims).join(INDEX);
    let bad = |why: String| Error::BadIndex(file.clone(), why);
    let text = match std::fs::read(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(ShimIndex::default()),
        Err(e) => return Err(bad(e.to_string())),
    };
    let index: ShimIndex = serde_json::from_slice(&text).map_err(|e| bad(e.to_string()))?;
    if index.schema != ShimIndex::SCHEMA {
        return Err(bad(format!("schema {} is not known", index.schema)));
    }
    Ok(index)
}

/// Where a command starts: in a project, or in a different folder.
pub struct Place<'a> {
    pub project: Option<&'a ShimProject>,
    pub scope: &'a ShimScope,
}

/// What a command starts.
#[derive(Debug, PartialEq)]
pub enum Program<'a> {
    /// A build of Webstack.
    Build(&'a ShimProgram),
    /// The next program with this name on `PATH` (CLI-13).
    System(PathBuf),
}

impl<'a> Place<'a> {
    /// The project whose root is the longest part of the folder (CLI-12).
    pub fn find(index: &'a ShimIndex, folder: Option<&Path>) -> Place<'a> {
        let real = folder.and_then(|f| f.canonicalize().ok());
        let project = index
            .projects
            .iter()
            .filter(|p| {
                let root = Path::new(&p.root);
                // The two are different if the folder is behind a link.
                [folder, real.as_deref()]
                    .into_iter()
                    .flatten()
                    .any(|f| search::contains(root, f))
            })
            .max_by_key(|p| p.root.len());
        let scope = project.map_or(&index.default, |p| &p.scope);
        Place { project, scope }
    }

    pub fn program(&self, name: &str, shims: &Path) -> Result<Program<'a>, Error> {
        let known = self.scope.programs.get(name);
        if let Some(p) = known
            && !p.argv.is_empty()
        {
            return Ok(Program::Build(p));
        }
        if known.is_none_or(|p| p.optional)
            && let Some(path) = search::next_on_path(name, shims)
        {
            return Ok(Program::System(path));
        }
        Err(match (known, self.project) {
            (None, _) if DATABASE.contains(&name) => Error::NoDatabase(name.into()),
            (None, _) => Error::NoVersion(name.into()),
            (Some(p), Some(project)) if !p.default => {
                Error::NotInProject(p.title.clone(), project.name.clone())
            }
            (Some(p), _) => Error::NotInstalled(p.title.clone()),
        })
    }
}

impl Program<'_> {
    fn settings(&self) -> Option<&ShimProgram> {
        match self {
            Program::Build(p) => Some(p),
            Program::System(_) => None,
        }
    }
}

/// Changes the variables of this process. The program gets them.
fn set_env(scope: &ShimScope, program: Option<&ShimProgram>) {
    let own = program.into_iter().flat_map(|p| &p.env);
    let absent = |name: &str| std::env::var_os(name).is_none();
    // For a name in both, the value of the user comes last.
    let defaults = own.chain(&scope.defaults).filter(|(name, _)| absent(name));
    let path = search::with_path(&scope.path, std::env::var_os("PATH"));
    // SAFETY: this process has only one thread.
    unsafe {
        for (name, value) in defaults.chain(&scope.env) {
            std::env::set_var(name, value);
        }
        std::env::set_var("PATH", path);
    }
}

fn start(program: &Program, args: &[OsString]) -> Result<i32, Error> {
    let (file, first): (&OsStr, &[String]) = match program {
        Program::Build(p) => (p.argv[0].as_ref(), &p.argv[1..]),
        Program::System(path) => (path.as_ref(), &[]),
    };
    start::run(file, first, args).map_err(|e| {
        let file = Path::new(file).to_path_buf();
        match program {
            Program::Build(_) if e.kind() == ErrorKind::NotFound => Error::Gone(file),
            _ => Error::Other(format!("cannot start {}: {e}", file.display())),
        }
    })
}

/// The text has one line, and says what to do (CLI-15).
#[derive(Debug, PartialEq)]
pub enum Error {
    NoVersion(String),
    NoDatabase(String),
    NotInProject(String, String),
    NotInstalled(String),
    Gone(PathBuf),
    BadIndex(PathBuf, String),
    Other(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::NoVersion(name) => write!(
                f,
                "no version of {name} is installed, and PATH has no other {name}. To install one, open Runtimes in Webstack."
            ),
            Error::NoDatabase(name) => write!(
                f,
                "{name} works only in the folder of a project that uses a database for it, and PATH has no other {name}."
            ),
            Error::NotInProject(what, project) => write!(
                f,
                "{what} is not installed. To install it, open the project \"{project}\" in Webstack."
            ),
            Error::NotInstalled(what) => write!(
                f,
                "{what} is not installed. To install it, open Runtimes in Webstack."
            ),
            Error::Gone(path) => {
                write!(
                    f,
                    "{} does not exist. Start Webstack, then try again.",
                    path.display()
                )
            }
            Error::BadIndex(path, why) => write!(
                f,
                "cannot read {} ({why}). Start Webstack, then try again.",
                path.display()
            ),
            Error::Other(why) => write!(f, "{why}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(title: &str, argv: &[&str]) -> ShimProgram {
        ShimProgram {
            title: title.into(),
            argv: argv.iter().map(|a| a.to_string()).collect(),
            ..Default::default()
        }
    }

    fn index(roots: &[&str]) -> ShimIndex {
        let projects = roots.iter().map(|root| ShimProject {
            name: root.to_string(),
            root: root.to_string(),
            ..Default::default()
        });
        ShimIndex {
            schema: 1,
            projects: projects.collect(),
            ..Default::default()
        }
    }

    #[test]
    fn finds_the_project_of_a_folder() {
        let index = index(&["/s/shop", "/s/shop/packages/api", "/s/shop2"]);
        let name = |folder: &str| {
            Place::find(&index, Some(Path::new(folder)))
                .project
                .map(|p| p.name.as_str())
        };
        assert_eq!(name("/s/shop"), Some("/s/shop"));
        assert_eq!(name("/s/shop/src/a"), Some("/s/shop"));
        assert_eq!(
            name("/s/shop/packages/api/src"),
            Some("/s/shop/packages/api")
        );
        assert_eq!(name("/s/shop2/x"), Some("/s/shop2"));
        assert_eq!(name("/s/shop3"), None);
        assert_eq!(name("/s"), None);
        assert!(Place::find(&index, None).project.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn finds_a_project_behind_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("shop");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&root, &link).unwrap();
        let index = index(&[root.to_str().unwrap()]);
        assert!(
            Place::find(&index, Some(&link.join("src")))
                .project
                .is_some()
        );
    }

    #[test]
    fn says_what_to_do() {
        let mut index = index(&["/s/shop"]);
        let none = "a-command-that-no-system-has";
        let mut missing = program("PHP 8.3", &[]);
        index.projects[0]
            .scope
            .programs
            .insert(none.into(), missing.clone());
        missing.optional = true;
        index.default.programs.insert(none.into(), missing);
        let shims = Path::new("/nowhere/shims");
        let error = |folder: &str, name: &str| {
            let place = Place::find(&index, Some(Path::new(folder)));
            place.program(name, shims).unwrap_err()
        };
        assert_eq!(
            error("/s/shop", none).to_string(),
            "PHP 8.3 is not installed. To install it, open the project \"/s/shop\" in Webstack."
        );
        assert_eq!(error("/s", none), Error::NotInstalled("PHP 8.3".into()));
        assert_eq!(error("/s", "x-y-z"), Error::NoVersion("x-y-z".into()));
        // Only if the system has no such program.
        if search::next_on_path("pg_restore", shims).is_none() {
            let e = error("/s/shop", "pg_restore");
            assert_eq!(e, Error::NoDatabase("pg_restore".into()));
        }
        for e in [error("/s", none), error("/s", "x-y-z")] {
            assert!(!e.to_string().contains('\n'));
        }
    }

    #[test]
    fn removes_scripts_that_have_a_command() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a", "a.cmd", "a.ps1", "b.ps1", "c.d.cmd", "c.d.ps1"] {
            std::fs::write(dir.path().join(name), "").unwrap();
        }
        remove_powershell_scripts(dir.path());
        remove_powershell_scripts(&dir.path().join("none"));
        let files = std::fs::read_dir(dir.path()).unwrap();
        let mut names: Vec<_> = files.map(|f| f.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, ["a", "a.cmd", "b.ps1", "c.d.cmd"]);
    }

    #[test]
    fn reads_the_index() {
        let dir = tempfile::tempdir().unwrap();
        let shims = dir.path().join("shims");
        let write = |text: &str| std::fs::write(dir.path().join(INDEX), text).unwrap();
        assert_eq!(read_index(&shims), Ok(ShimIndex::default()));
        write(&serde_json::to_string(&index(&["/s"])).unwrap());
        assert_eq!(read_index(&shims).unwrap().projects.len(), 1);
        write("{");
        assert!(matches!(read_index(&shims), Err(Error::BadIndex(..))));
        write(
            r#"{"schema":2,"default":{"path":[],"env":{},"defaults":{},"programs":{}},"projects":[]}"#,
        );
        assert!(matches!(read_index(&shims), Err(Error::BadIndex(..))));
    }
}
