//! Guard role: one small process per child on macOS, and per command
//! of the user on Linux.
//!
//! The guard starts the child and reports on the pipe `--fd`, one line each:
//! `pid <n>` or `error <errno>`, and at the end `exit <code>` or
//! `signal <n>`. When the supervisor is gone, the guard sends the stop signal
//! to the child, and SIGKILL after 15 s.
//!
//! With `--tree <ms>`, the end is the end of the whole process group. The rest
//! of the group has this time to stop after the end of the child.

#[cfg(not(unix))]
pub fn run(_args: &[std::ffi::OsString]) -> Result<u8, String> {
    Err("the guard role is not available on this platform".into())
}

#[cfg(unix)]
pub use unix::*;

#[cfg(unix)]
mod unix {
    use crate::platform::{Exit, signal_tree, stop_signal};
    use std::ffi::OsString;
    use std::fs::File;
    use std::io::{BufRead, Write};
    use std::os::fd::{FromRawFd, RawFd};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};

    const GRACE: Duration = Duration::from_secs(15);
    /// After a stop, all processes of a group have the signal already. A second
    /// one can stop them before they are ready.
    const BEFORE_SIGNAL: Duration = Duration::from_secs(2);

    #[derive(Debug, PartialEq)]
    pub enum Report {
        Pid(u32),
        /// The program did not start; the value is `errno`.
        Error(i32),
        Exit(Exit),
    }

    impl Report {
        pub fn read(from: &mut impl BufRead) -> Option<Report> {
            let mut line = String::new();
            from.read_line(&mut line).ok()?;
            let (kind, value) = line.trim_end().split_once(' ')?;
            let n: i32 = value.parse().ok()?;
            Some(match kind {
                "pid" => Report::Pid(n as u32),
                "error" => Report::Error(n),
                "exit" => Report::Exit(Exit {
                    code: Some(n),
                    signal: None,
                }),
                "signal" => Report::Exit(Exit {
                    code: None,
                    signal: Some(n),
                }),
                _ => return None,
            })
        }

        fn write(&self, to: &mut impl Write) {
            // No reader means that the supervisor is gone.
            let _ = match self {
                Report::Pid(n) => writeln!(to, "pid {n}"),
                Report::Error(n) => writeln!(to, "error {n}"),
                Report::Exit(Exit {
                    signal: Some(n), ..
                }) => writeln!(to, "signal {n}"),
                Report::Exit(Exit { code, .. }) => writeln!(to, "exit {}", code.unwrap_or(1)),
            };
        }
    }

    struct Args {
        fd: RawFd,
        signal: libc::c_int,
        tree: Option<Duration>,
        program: OsString,
        args: Vec<OsString>,
    }

    fn parse(args: &[OsString]) -> Result<Args, String> {
        let (mut fd, mut signal, mut tree) = (None, None, None);
        let mut it = args.iter();
        while let Some(a) = it.next() {
            match a.to_str() {
                Some("--fd") => fd = it.next().and_then(|v| v.to_str()?.parse().ok()),
                Some("--signal") => signal = it.next().and_then(|v| v.to_str()),
                Some("--tree") => tree = it.next().and_then(|v| v.to_str()?.parse().ok()),
                Some("--") => break,
                _ => return Err(format!("guard: unknown argument: {}", a.to_string_lossy())),
            }
        }
        Ok(Args {
            fd: fd
                .filter(|fd| *fd > 2)
                .ok_or("guard: --fd needs a number above 2")?,
            signal: stop_signal(signal),
            tree: tree.map(Duration::from_millis),
            program: it.next().ok_or("guard: no program")?.clone(),
            args: it.cloned().collect(),
        })
    }

    pub fn run(args: &[OsString]) -> Result<u8, String> {
        let a = parse(args)?;
        // SAFETY: the supervisor passed this fd for us; nothing else uses it.
        let mut report = unsafe {
            if libc::fcntl(a.fd, libc::F_SETFD, libc::FD_CLOEXEC) != 0 {
                return Err(format!("guard: fd {} is not open", a.fd));
            }
            File::from_raw_fd(a.fd)
        };
        // The processes of the group that lose their parent come to the guard.
        #[cfg(target_os = "linux")]
        // SAFETY: plain syscall with constant arguments.
        unsafe {
            libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1);
        }
        // SAFETY: plain syscall.
        let supervisor = unsafe { libc::getppid() };
        let mut child = match Command::new(&a.program)
            .args(&a.args)
            .process_group(0)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                Report::Error(e.raw_os_error().unwrap_or(libc::ENOENT)).write(&mut report);
                return Ok(127);
            }
        };
        let pid = child.id();
        Report::Pid(pid).write(&mut report);
        thread::spawn(move || {
            wait_parent_gone(supervisor);
            signal_tree(pid, a.signal);
            thread::sleep(GRACE);
            signal_tree(pid, libc::SIGKILL);
        });
        let exit = child
            .wait()
            .map(|st| Exit {
                code: st.code(),
                signal: st.signal(),
            })
            .unwrap_or_default();
        if let Some(grace) = a.tree
            && !wait_group(pid, BEFORE_SIGNAL.min(grace))
        {
            signal_tree(pid, a.signal);
            wait_group(pid, grace.saturating_sub(BEFORE_SIGNAL));
        }
        // The group can still hold grandchildren.
        // SAFETY: plain syscall; ESRCH (group gone) is fine.
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
        Report::Exit(exit).write(&mut report);
        Ok(0)
    }

    /// Waits until the group has no process. Returns false after `limit`.
    fn wait_group(group: u32, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        loop {
            // SAFETY: plain syscalls. The child itself is reaped already.
            let empty = unsafe {
                while libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) > 0 {}
                libc::killpg(group as libc::pid_t, 0) != 0
            };
            if empty || Instant::now() >= end {
                return empty;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Returns when `parent` is no longer the parent of this process.
    fn wait_parent_gone(parent: libc::pid_t) {
        #[cfg(target_os = "macos")]
        // SAFETY: the kevent structs are valid for the calls.
        unsafe {
            let kq = libc::kqueue();
            let watch = libc::kevent {
                ident: parent as usize,
                filter: libc::EVFILT_PROC,
                flags: libc::EV_ADD | libc::EV_ONESHOT,
                fflags: libc::NOTE_EXIT,
                data: 0,
                udata: std::ptr::null_mut(),
            };
            let mut event = watch;
            // If the parent is gone already, kevent fails or the check below
            // sees it.
            if kq >= 0
                && libc::kevent(kq, &watch, 1, std::ptr::null_mut(), 0, std::ptr::null()) == 0
                && libc::getppid() == parent
            {
                libc::kevent(kq, std::ptr::null(), 0, &mut event, 1, std::ptr::null());
            }
        }
        // SAFETY: plain syscall.
        while unsafe { libc::getppid() } == parent {
            thread::sleep(Duration::from_millis(500));
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn report_lines() {
            for r in [
                Report::Pid(12),
                Report::Error(2),
                Report::Exit(Exit {
                    code: Some(3),
                    signal: None,
                }),
                Report::Exit(Exit {
                    code: None,
                    signal: Some(15),
                }),
            ] {
                let mut buf = Vec::new();
                r.write(&mut buf);
                assert_eq!(Report::read(&mut buf.as_slice()), Some(r));
            }
            assert_eq!(Report::read(&mut "".as_bytes()), None);
        }

        #[test]
        fn arguments() {
            let os = |v: &[&str]| v.iter().map(OsString::from).collect::<Vec<_>>();
            let a = parse(&os(&["--fd", "5", "--signal", "QUIT", "--", "p", "--fd"])).unwrap();
            assert_eq!((a.fd, a.signal, a.tree), (5, libc::SIGQUIT, None));
            assert_eq!((a.program, a.args), ("p".into(), os(&["--fd"])));
            for bad in [
                &["--", "p"][..],
                &["--fd", "1", "--", "p"],
                &["--fd", "5"],
                &["x"],
            ] {
                assert!(parse(&os(bad)).is_err());
            }
        }
    }
}
