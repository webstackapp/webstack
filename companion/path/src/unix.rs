//! The profiles of zsh, bash and fish.

use crate::Folders;
use crate::profile::{Lines, Profile, Syntax};
use crate::shell::User;
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use webstack_rpc::{PathState, PathStatus};

type Vars = HashMap<OsString, OsString>;

pub fn status(folders: &Folders, commands: &[String]) -> Result<PathStatus, String> {
    status_of(&User::current()?, folders, commands)
}

pub fn install(folders: &Folders) -> Result<(), String> {
    install_for(&User::current()?, folders)
}

pub fn remove(_folders: &Folders) -> Result<(), String> {
    remove_for(&User::current()?)
}

fn status_of(user: &User, folders: &Folders, commands: &[String]) -> Result<PathStatus, String> {
    let vars = user.environment();
    let all = profiles(user, vars.as_ref());
    let mut found = Vec::new();
    let mut own = Vec::new();
    for p in &all {
        let lines = p.profile.read(folders)?;
        if lines != Lines::None {
            found.push(p.profile.file.to_string_lossy().into_owned());
        }
        if p.own {
            own.push(lines);
        }
    }
    if found.is_empty() {
        return Ok(PathStatus {
            state: PathState::Off,
            files: found,
            before: Vec::new(),
        });
    }
    let path = vars.as_ref().and_then(|v| v.get(&OsString::from("PATH")));
    let before = path.map_or_else(Vec::new, |path| folders.before(commands, path));
    let wrong = |l: &Lines| match l {
        Lines::None | Lines::Different => true,
        Lines::NotLast => !before.is_empty(),
        Lines::Last => false,
    };
    Ok(PathStatus {
        state: if own.iter().any(wrong) {
            PathState::Changed
        } else {
            PathState::On
        },
        files: found,
        before,
    })
}

fn install_for(user: &User, folders: &Folders) -> Result<(), String> {
    let all = profiles(user, user.environment().as_ref());
    let used: Vec<_> = all
        .iter()
        .filter(|p| p.own || p.profile.file.exists())
        .collect();
    if used.is_empty() {
        return Err(format!(
            "Webstack knows the shells zsh, bash and fish, but not {}. Put this folder at the start of PATH in the profile of your shell: {}",
            user.shell_name(),
            folders.shims.display()
        ));
    }
    used.iter().try_for_each(|p| p.profile.install(folders))
}

fn remove_for(user: &User) -> Result<(), String> {
    // One bad file must not stop the others.
    let all = profiles(user, user.environment().as_ref());
    let results: Vec<_> = all.iter().map(|p| p.profile.remove()).collect();
    results.into_iter().collect()
}

struct Candidate {
    profile: Profile,
    /// A new terminal of the user reads it.
    own: bool,
}

fn profiles(user: &User, vars: Option<&Vars>) -> Vec<Candidate> {
    let folder = |name: &str| {
        let value = vars.and_then(|v| v.get(&OsString::from(name)));
        value.map(PathBuf::from).filter(|p| p.is_absolute())
    };
    let zsh = folder("ZDOTDIR").unwrap_or_else(|| user.home.clone());
    let config = folder("XDG_CONFIG_HOME").unwrap_or_else(|| user.home.join(".config"));
    let mut files = vec![
        ("zsh", zsh.join(".zshrc"), Syntax::Posix),
        ("bash", user.home.join(".bashrc"), Syntax::Posix),
        ("fish", config.join("fish/config.fish"), Syntax::Fish),
    ];
    // A login shell of bash reads only the first of these files.
    if cfg!(target_os = "macos") {
        files[1].1 = bash_login(&user.home);
    }
    let own = |name: &str| name == user.shell_name();
    files
        .into_iter()
        .map(|(name, file, syntax)| Candidate {
            profile: Profile { file, syntax },
            own: own(name),
        })
        .collect()
}

fn bash_login(home: &Path) -> PathBuf {
    let names = [".bash_profile", ".bash_login", ".profile"];
    let mut files = names.iter().map(|n| home.join(n));
    files
        .find(|f| f.exists())
        .unwrap_or_else(|| home.join(names[0]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell::installed;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    struct Home {
        dir: tempfile::TempDir,
        folders: Folders,
        user: User,
    }

    /// None if the shell is not installed.
    fn home(shell: &str) -> Option<Home> {
        let shell = installed(shell)?;
        let dir = tempfile::Builder::new().prefix("it's ").tempdir().unwrap();
        let folders = Folders::new(&dir.path().join("a data"));
        let user = User {
            home: dir.path().into(),
            shell,
            env: Vec::new(),
        };
        let h = Home { dir, folders, user };
        h.program("a data/shims");
        Some(h)
    }

    impl Home {
        fn program(&self, folder: &str) -> PathBuf {
            let folder = self.dir.path().join(folder);
            fs::create_dir_all(&folder).unwrap();
            let file = folder.join("php");
            fs::write(&file, "").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            file
        }

        fn status(&self) -> PathStatus {
            status_of(&self.user, &self.folders, &["php".into()]).unwrap()
        }

        fn path(&self) -> Vec<PathBuf> {
            let vars = self.user.environment().unwrap();
            std::env::split_paths(&vars[&OsString::from("PATH")]).collect()
        }
    }

    fn works_in(shell: &str, other: &str) {
        let Some(h) = home(shell) else { return };
        assert_eq!(h.status().state, PathState::Off);
        install_for(&h.user, &h.folders).unwrap();
        let status = h.status();
        assert_eq!((status.state, status.files.len()), (PathState::On, 1));
        assert_eq!(status.before, []);
        assert_eq!(
            h.path()[..2],
            [h.folders.shims.clone(), h.folders.npm.clone()]
        );

        // A version manager adds its line at the end.
        let php = h.program("other");
        let file = PathBuf::from(&status.files[0]);
        let old = fs::read_to_string(&file).unwrap();
        let line = other.replace("DIR", "$HOME/other");
        fs::write(&file, format!("{old}\necho hello\n{line}\n")).unwrap();
        let status = h.status();
        assert_eq!(status.state, PathState::Changed);
        assert_eq!(status.before[0].path, php.to_string_lossy());
        install_for(&h.user, &h.folders).unwrap();
        assert_eq!(
            (h.status().state, h.status().before),
            (PathState::On, vec![])
        );

        remove_for(&h.user).unwrap();
        assert_eq!(h.status().state, PathState::Off);
        assert!(!h.path().contains(&h.folders.shims));
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            format!("\necho hello\n{line}\n")
        );
    }

    #[test]
    fn works_in_bash() {
        works_in("bash", r#"export PATH="DIR:$PATH""#);
    }

    #[test]
    fn works_in_zsh() {
        works_in("zsh", r#"export PATH="DIR:$PATH""#);
    }

    #[test]
    fn works_in_fish() {
        works_in("fish", r#"set -gx PATH "DIR" $PATH"#);
    }

    /// The removal of a package does not change the files of the user.
    #[test]
    fn lines_do_nothing_without_the_app() {
        for shell in ["bash", "zsh", "fish"] {
            let Some(mut h) = home(shell) else { continue };
            let app = h.program("it's the app");
            h.folders.app = Some(app.clone());
            install_for(&h.user, &h.folders).unwrap();
            assert_eq!(h.status().state, PathState::On);
            assert_eq!(h.path()[0], h.folders.shims);
            fs::remove_file(app).unwrap();
            assert!(!h.path().contains(&h.folders.shims), "{shell}");
            // An AppImage uses other lines.
            h.folders.app = None;
            assert_eq!(h.status().state, PathState::Changed);
        }
    }

    /// The user can move the config of zsh with `~/.zshenv`.
    #[test]
    fn follows_the_folder_of_zsh() {
        let Some(h) = home("zsh") else { return };
        fs::write(h.dir.path().join(".zshenv"), "export ZDOTDIR=\"$HOME/z\"\n").unwrap();
        install_for(&h.user, &h.folders).unwrap();
        assert!(h.dir.path().join("z/.zshrc").exists());
        assert_eq!(h.status().state, PathState::On);
    }

    #[test]
    fn changes_all_profiles_that_exist() {
        let Some(h) = home("bash") else { return };
        fs::write(h.dir.path().join(".zshrc"), "").unwrap();
        install_for(&h.user, &h.folders).unwrap();
        assert_eq!(h.status().files.len(), 2);
        assert!(!h.dir.path().join(".config").exists());
    }

    #[test]
    fn says_what_to_do_for_a_different_shell() {
        let Some(mut h) = home("bash") else { return };
        h.user.shell = "/bin/nu".into();
        let error = install_for(&h.user, &h.folders).unwrap_err();
        assert!(
            error.contains("not nu") && error.contains("shims"),
            "{error}"
        );
    }

    #[test]
    fn does_not_wait_for_a_program_of_the_profile() {
        let Some(h) = home("bash") else { return };
        let file = if cfg!(target_os = "macos") {
            ".bash_profile"
        } else {
            ".bashrc"
        };
        fs::write(h.dir.path().join(file), "sleep 60 &\n").unwrap();
        let start = std::time::Instant::now();
        assert!(h.user.environment().is_some());
        assert!(start.elapsed().as_secs() < 8);
    }
}
