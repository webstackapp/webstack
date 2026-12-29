//! Platform parts of process control.
//!
//! - Linux: process group and parent-death signal.
//! - macOS: a guard process per child (`guard.rs`).
//! - Windows: a Job Object per child.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use webstack_rpc::{ReloadSpec, StopMethod, StopSpec};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

/// Only Windows blocks programs in a way that has its own error.
#[cfg(unix)]
pub fn is_blocked(_: &std::io::Error) -> bool {
    false
}

/// What to start. Paths are final here.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub env_clear: bool,
    /// A command line of the user (PROC-2).
    pub shell: bool,
    /// The program must not have administrator rights.
    #[cfg(windows)]
    pub limited: bool,
    pub stdin: Stdin,
    /// The macOS guard needs the signal to stop the child on its own.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub stop: StopSpec,
    /// Sockets that the child inherits with the same numbers.
    #[cfg(unix)]
    pub sockets: Vec<std::sync::Arc<std::os::fd::OwnedFd>>,
}

/// What the child reads from stdin.
#[derive(Debug, Clone)]
pub enum Stdin {
    Empty,
    /// Open, but with no input.
    Open,
    File(PathBuf),
}

/// The shell of the system, and its arguments for a command line.
pub fn shell(line: &str) -> (PathBuf, Vec<String>) {
    if cfg!(windows) {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        // With `/s`, cmd.exe removes only the first and the last quote. `/d`:
        // no programs from the registry.
        let args = format!("/d /s /c \"{line}\"");
        (PathBuf::from(root).join("System32\\cmd.exe"), vec![args])
    } else {
        ("/bin/sh".into(), vec!["-c".into(), line.into()])
    }
}

impl Launch {
    /// A command for `program` with the environment and folder of the child.
    fn command(&self, program: &std::path::Path) -> Command {
        let mut cmd = Command::new(program);
        cmd.stdin(Stdio::null()) // for a stop or reload program
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        unblock_signals(&mut cmd);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            // The supervisor has no console, so each program would open one.
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if self.env_clear {
            cmd.env_clear();
        }
        cmd.envs(&self.env);
        if let Some(cwd) = &self.cwd {
            cmd.current_dir(cwd);
        }
        cmd
    }

    fn stdin(&self) -> std::io::Result<Stdio> {
        Ok(match &self.stdin {
            Stdin::Empty => Stdio::null(),
            Stdin::Open => Stdio::piped(),
            Stdin::File(path) => std::fs::File::open(path)?.into(),
        })
    }

    /// A stop or reload program. It gets the environment of
    /// the child and `env`.
    fn control_command(
        &self,
        argv: &[String],
        env: &BTreeMap<String, String>,
        pid: u32,
    ) -> Option<Command> {
        let (program, args) = argv.split_first()?;
        let mut cmd = self.command(program.as_ref());
        cmd.args(args.iter().map(|a| a.replace("{pid}", &pid.to_string())))
            .envs(env)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Some(cmd)
    }
}

impl Proc {
    /// Asks the child to read its config again. Returns false if that was
    /// not possible.
    pub fn reload(&self, spec: &ReloadSpec) -> bool {
        match spec.method {
            StopMethod::Command => run_control_command(self.launch.control_command(
                &spec.argv,
                &BTreeMap::new(),
                self.pid(),
            )),
            StopMethod::Signal => self.signal_main(spec.signal.as_deref()),
            StopMethod::Event => self.set_event(spec.event.as_deref()),
            StopMethod::Terminate => false,
        }
    }
}

/// How a child ended.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

/// Starts a stop or reload program and reaps it in the background.
fn run_control_command(cmd: Option<Command>) -> bool {
    let Some(mut cmd) = cmd else { return false };
    match cmd.spawn() {
        Ok(mut c) => {
            std::thread::spawn(move || {
                let _ = c.wait();
            });
            true
        }
        Err(e) => {
            log_line!("supervisor: cannot run the stop or reload program: {e}");
            false
        }
    }
}
