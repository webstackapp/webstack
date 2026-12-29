//! The variables of a new terminal. Only the shell of the user knows them.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

/// A profile can wait for the network or for an answer of the user.
const TIMEOUT: Duration = Duration::from_secs(10);
/// A profile can also print text.
const MARK: &str = "webstack-environment";

pub struct User {
    pub home: PathBuf,
    pub shell: PathBuf,
    /// More variables of the session.
    pub env: Vec<(OsString, OsString)>,
}

impl User {
    /// The user of this process. An app on macOS has a small environment, but
    /// it has these variables.
    pub fn current() -> Result<User, String> {
        let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
        let home = var("HOME").ok_or("HOME is not set")?;
        let names = ["USER", "LOGNAME", "LANG", "TMPDIR", "XDG_CONFIG_HOME"];
        let env = names.iter().filter_map(|n| Some((n.into(), var(n)?)));
        Ok(User {
            home: home.into(),
            shell: var("SHELL").map_or_else(|| "/bin/sh".into(), PathBuf::from),
            env: env.collect(),
        })
    }

    /// The name of the shell, for example `zsh`.
    pub fn shell_name(&self) -> &str {
        self.shell.file_name().and_then(OsStr::to_str).unwrap_or("")
    }

    /// None if the shell does not answer.
    pub fn environment(&self) -> Option<HashMap<OsString, OsString>> {
        // A new terminal is a login shell on macOS only.
        let login: &[&str] = if cfg!(target_os = "macos") {
            &["-l"]
        } else {
            &[]
        };
        let command = format!("echo {MARK}; /usr/bin/env; echo {MARK}");
        let mut shell = Command::new(&self.shell);
        shell
            .args(login)
            .args(["-i", "-c", &command])
            .env_clear()
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .env("HOME", &self.home)
            .env("SHELL", &self.shell)
            .env("TERM", "dumb")
            .env("PATH", system_path())
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // SAFETY: `setsid` is safe between fork and exec. Without a terminal,
        // the shell cannot stop this process or read from its terminal.
        unsafe {
            shell.pre_exec(|| {
                libc::setsid();
                Ok(())
            })
        };
        let mut child = shell.spawn().ok()?;
        let mut stdout = child.stdout.take()?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            // A program that the profile started can keep the stream open.
            let mut text = Vec::new();
            let mut part = [0; 4096];
            while let Ok(n @ 1..) = stdout.read(&mut part) {
                text.extend(&part[..n]);
                if let Some(result) = parse(&text) {
                    let _ = tx.send(result);
                    return;
                }
            }
        });
        let result = rx.recv_timeout(TIMEOUT).ok();
        // SAFETY: the child is not reaped yet, so its group is its own.
        unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
        let _ = child.wait();
        result
    }
}

/// What a program of the desktop gets before a profile changes it.
fn system_path() -> &'static str {
    if cfg!(target_os = "macos") {
        "/usr/bin:/bin:/usr/sbin:/sbin"
    } else {
        "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    }
}

fn parse(text: &[u8]) -> Option<HashMap<OsString, OsString>> {
    let lines: Vec<&[u8]> = text.split(|&c| c == b'\n').collect();
    let mut marks = (0..lines.len().saturating_sub(1)).filter(|&i| lines[i] == MARK.as_bytes());
    let (begin, end) = (marks.next()?, marks.next()?);
    let vars = lines[begin + 1..end].iter().filter_map(|line| {
        let i = line.iter().position(|&c| c == b'=')?;
        let text = |t: &[u8]| OsStr::from_bytes(t).to_os_string();
        Some((text(&line[..i]), text(&line[i + 1..])))
    });
    Some(vars.collect())
}

/// Finds an installed shell for the tests.
#[cfg(test)]
pub fn installed(name: &str) -> Option<PathBuf> {
    ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        .iter()
        .map(|dir| PathBuf::from(dir).join(name))
        .find(|p| p.exists())
}
