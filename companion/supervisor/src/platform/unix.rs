use super::{Exit, Launch, run_control_command};
use crate::state::{Entry, ProcInfo, Process};
use std::io::{BufReader, PipeReader};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use webstack_rpc::{StopMethod, StopSpec};

/// The signals that ask a program to end.
fn end_signals() -> libc::sigset_t {
    // SAFETY: `sigemptyset` fills the value.
    unsafe {
        let mut set = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&mut set, signal);
        }
        set
    }
}

/// Waits until the system or the user asks the supervisor to end, for example
/// at a restart of the computer.
pub fn wait_for_signal() {
    let mut signal = 0;
    // SAFETY: valid pointers.
    unsafe {
        libc::sigwait(&end_signals(), &mut signal);
    }
}

/// A new program gets the blocked signals of the supervisor, so a stop signal
/// would not reach it.
pub(super) fn unblock_signals(cmd: &mut std::process::Command) {
    let signals = end_signals();
    // SAFETY: pthread_sigmask is async-signal-safe, and the pointers are valid.
    unsafe {
        cmd.pre_exec(move || {
            match libc::pthread_sigmask(libc::SIG_UNBLOCK, &signals, std::ptr::null_mut()) {
                0 => Ok(()),
                e => Err(std::io::Error::from_raw_os_error(e)),
            }
        });
    }
}

/// Prepares the supervisor process. Call it before other threads start.
pub fn init() {
    // Only `wait_for_signal` gets these signals. New threads block them too.
    // SAFETY: valid pointers.
    unsafe {
        libc::pthread_sigmask(libc::SIG_BLOCK, &end_signals(), std::ptr::null_mut());
    }
    // Grandchildren that lose their parent come to the supervisor.
    #[cfg(target_os = "linux")]
    // SAFETY: plain syscall with constant arguments.
    unsafe {
        libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1);
    }
}

/// A started child. The child leads its own process group, so a stop
/// reaches its whole tree (PROC-7).
pub struct Proc {
    pid: u32,
    guard_pid: Option<u32>,
    pub(super) launch: Launch,
    /// Open for as long as the child runs.
    _stdin: Option<ChildStdin>,
}

/// Lets the child keep these file descriptors.
fn inherit(cmd: &mut std::process::Command, fds: impl Iterator<Item = RawFd>) {
    let fds: Vec<RawFd> = fds.collect();
    if fds.is_empty() {
        return;
    }
    // SAFETY: fcntl is async-signal-safe, and the closure does not allocate.
    unsafe {
        cmd.pre_exec(move || {
            for fd in &fds {
                if libc::fcntl(*fd, libc::F_SETFD, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
}

/// Waits for the end of a child, on its own thread.
pub struct Waiter {
    child: Child,
    /// The pipe of the guard, if the child has one.
    report: Option<BufReader<PipeReader>>,
}

pub struct Spawned {
    pub proc: Proc,
    pub waiter: Waiter,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

impl Proc {
    /// The parent-death signal of Linux reaches only the child, and not what
    /// the child started. A command of the user is often a tree of programs,
    /// so it has a guard on Linux too.
    pub fn spawn(launch: Launch) -> std::io::Result<Spawned> {
        #[cfg(not(target_os = "macos"))]
        if !launch.shell {
            return Self::spawn_direct(launch);
        }
        Self::spawn_guarded(launch)
    }

    /// Must run on a thread that lives as long as the supervisor: Linux
    /// sends the parent-death signal when the parent *thread* ends.
    #[cfg(not(target_os = "macos"))]
    fn spawn_direct(launch: Launch) -> std::io::Result<Spawned> {
        let mut cmd = launch.command(&launch.program);
        cmd.args(&launch.args).process_group(0);
        cmd.stdin(launch.stdin()?);
        inherit(&mut cmd, launch.sockets.iter().map(|s| s.as_raw_fd()));
        #[cfg(target_os = "linux")]
        {
            let parent = std::process::id() as libc::pid_t;
            // SAFETY: only async-signal-safe calls between fork and exec.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    // The parent can be gone before prctl ran.
                    if libc::getppid() != parent {
                        libc::_exit(1);
                    }
                    Ok(())
                });
            }
        }
        let mut child = cmd.spawn()?;
        Ok(Spawned {
            proc: Proc {
                pid: child.id(),
                guard_pid: None,
                launch,
                _stdin: child.stdin.take(),
            },
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            waiter: Waiter {
                child,
                report: None,
            },
        })
    }

    /// macOS has no parent-death signal. A guard process starts the child,
    /// reports its pid and exit on a pipe, and stops it when the supervisor
    /// is gone.
    fn spawn_guarded(launch: Launch) -> std::io::Result<Spawned> {
        use crate::guard::Report;
        let (reader, writer) = std::io::pipe()?;
        let fd = writer.as_raw_fd();
        let mut cmd = launch.command(&std::env::current_exe()?);
        cmd.arg("guard").arg("--fd").arg(fd.to_string());
        if let Some(s) = &launch.stop.signal {
            cmd.arg("--signal").arg(s);
        }
        if launch.shell {
            cmd.arg("--tree").arg(launch.stop.timeout_ms.to_string());
        }
        cmd.stdin(launch.stdin()?);
        cmd.arg("--")
            .arg(&launch.program)
            .args(&launch.args)
            .process_group(0);
        // The guard does not close the sockets, so its child gets them too.
        let sockets = launch.sockets.iter().map(|s| s.as_raw_fd());
        inherit(&mut cmd, sockets.chain([fd]));
        let mut child = cmd.spawn()?;
        drop(writer);
        let mut report = BufReader::new(reader);
        let pid = match Report::read(&mut report) {
            Some(Report::Pid(pid)) => pid,
            other => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(match other {
                    Some(Report::Error(code)) => std::io::Error::from_raw_os_error(code),
                    _ => std::io::Error::other("the guard did not start the program"),
                });
            }
        };
        Ok(Spawned {
            proc: Proc {
                pid,
                guard_pid: Some(child.id()),
                launch,
                _stdin: child.stdin.take(),
            },
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            waiter: Waiter {
                child,
                report: Some(report),
            },
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn guard_pid(&self) -> Option<u32> {
        self.guard_pid
    }

    pub fn job_pids(&self) -> Vec<u32> {
        Vec::new()
    }

    pub fn stop(&self, spec: &StopSpec) {
        match spec.method {
            StopMethod::Terminate => self.kill(),
            StopMethod::Command
                if run_control_command(
                    self.launch.control_command(&spec.argv, &spec.env, self.pid),
                ) => {}
            _ => signal_tree(self.pid, stop_signal(spec.signal.as_deref())),
        }
    }

    pub fn kill(&self) {
        signal_tree(self.pid, libc::SIGKILL);
    }

    /// Sends a signal to the child only.
    pub(super) fn signal_main(&self, name: Option<&str>) -> bool {
        let Some(sig) = name.and_then(signal_number) else {
            return false;
        };
        // SAFETY: plain syscall.
        unsafe { libc::kill(self.pid as libc::pid_t, sig) == 0 }
    }

    pub(super) fn set_event(&self, _name: Option<&str>) -> bool {
        false
    }
}

impl Waiter {
    pub fn wait(mut self) -> Exit {
        use crate::guard::Report;
        let Some(mut report) = self.report else {
            return match self.child.wait() {
                Ok(st) => Exit {
                    code: st.code(),
                    signal: st.signal(),
                },
                Err(_) => Exit::default(),
            };
        };
        let exit = match Report::read(&mut report) {
            Some(Report::Exit(exit)) => exit,
            // The guard itself was killed.
            _ => Exit {
                code: None,
                signal: Some(libc::SIGKILL),
            },
        };
        let _ = self.child.wait();
        exit
    }
}

/// Sends a signal to the process group of `pid`. PHP-FPM makes its own
/// group, so the group of `pid` can be missing; then only `pid` gets it.
pub fn signal_tree(pid: u32, sig: libc::c_int) {
    let pid = pid as libc::pid_t;
    // SAFETY: plain syscalls; ESRCH (already gone) is fine.
    unsafe {
        if libc::killpg(pid, sig) != 0 {
            libc::kill(pid, sig);
        }
    }
}

pub fn stop_signal(name: Option<&str>) -> libc::c_int {
    name.and_then(signal_number).unwrap_or(libc::SIGTERM)
}

pub fn signal_number(name: &str) -> Option<libc::c_int> {
    Some(match name.trim_start_matches("SIG") {
        "TERM" => libc::SIGTERM,
        "INT" => libc::SIGINT,
        "QUIT" => libc::SIGQUIT,
        "HUP" => libc::SIGHUP,
        "KILL" => libc::SIGKILL,
        "USR1" => libc::SIGUSR1,
        "USR2" => libc::SIGUSR2,
        "WINCH" => libc::SIGWINCH,
        _ => return None,
    })
}

/// Reaps adopted grandchildren (subreaper). `known` children have their own
/// waiting thread, so this must not take their exit status.
#[cfg(target_os = "linux")]
pub fn reap_orphans(known: impl Fn(u32) -> bool) {
    loop {
        // SAFETY: siginfo_t is plain data; WNOWAIT leaves the zombie in place.
        let pid = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let flags = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
            if libc::waitid(libc::P_ALL, 0, &mut info, flags) != 0 {
                return;
            }
            info.si_pid()
        };
        if pid == 0 || known(pid as u32) {
            return;
        }
        // SAFETY: the pid is a zombie child that no thread waits for.
        unsafe {
            libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG);
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn reap_orphans(_known: impl Fn(u32) -> bool) {}

pub fn stop_pid(pid: u32, kill: bool) {
    let sig = if kill { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: plain syscall.
    unsafe {
        libc::kill(pid as libc::pid_t, sig);
    }
}

#[cfg(target_os = "linux")]
fn stat_fields(pid: u32) -> Option<Vec<String>> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The name (field 2) can contain spaces and brackets. Index 0 is field 3.
    let rest = &stat[stat.rfind(')')? + 1..];
    Some(rest.split_whitespace().map(Into::into).collect())
}

#[cfg(target_os = "linux")]
pub fn proc_info(pid: u32) -> Option<ProcInfo> {
    let fields = stat_fields(pid)?;
    if fields.first()? == "Z" {
        return None;
    }
    let ticks: u64 = fields.get(19)?.parse().ok()?; // field 22, starttime
    let boot: u64 = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    // SAFETY: plain call.
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
    Some(ProcInfo {
        start_time: boot + ticks / hz,
        exe: std::fs::read_link(format!("/proc/{pid}/exe")).ok()?,
    })
}

/// The process group of a child of the last run.
#[cfg(target_os = "linux")]
pub fn tree_of(child: &Entry) -> Vec<u32> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return vec![child.pid];
    };
    let group = child.pid.to_string();
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .filter(|pid| *pid == child.pid || stat_fields(*pid).is_some_and(|f| f[2] == group))
        .collect()
}

#[cfg(target_os = "linux")]
pub fn processes() -> Vec<Process> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    dir.filter_map(|e| {
        let pid = e.ok()?.file_name().to_str()?.parse().ok()?;
        // Field 4.
        let parent = stat_fields(pid)?.get(1)?.parse().ok()?;
        Some(Process { pid, parent })
    })
    .collect()
}

#[cfg(target_os = "macos")]
fn bsd_info(pid: u32) -> Option<libc::proc_bsdinfo> {
    // SAFETY: the buffer has the size that is passed; the result is checked.
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let n = libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&raw mut info).cast(),
            size,
        );
        (n == size).then_some(info)
    }
}

#[cfg(target_os = "macos")]
pub fn processes() -> Vec<Process> {
    // SAFETY: without a buffer, the call returns the number of processes.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) }.max(0) as usize;
    // More processes can start between the two calls.
    let mut pids = vec![0 as libc::pid_t; count + 256];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    // SAFETY: the buffer has the size that is passed.
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(n.max(0) as usize);
    pids.into_iter()
        .filter(|p| *p > 0)
        .filter_map(|p| {
            let pid = p as u32;
            // The processes of other users give no information.
            let parent = bsd_info(pid)?.pbi_ppid;
            Some(Process { pid, parent })
        })
        .collect()
}

#[cfg(target_os = "macos")]
pub fn proc_info(pid: u32) -> Option<ProcInfo> {
    use std::os::unix::ffi::OsStringExt;
    let info = bsd_info(pid)?;
    // SAFETY: the buffer has the size that is passed; the result is checked.
    unsafe {
        let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let n = libc::proc_pidpath(
            pid as libc::c_int,
            path.as_mut_ptr().cast(),
            path.len() as u32,
        );
        if n <= 0 {
            return None;
        }
        path.truncate(n as usize);
        Some(ProcInfo {
            start_time: info.pbi_start_tvsec,
            exe: std::ffi::OsString::from_vec(path).into(),
        })
    }
}

/// The process group of a child of the last run.
#[cfg(target_os = "macos")]
pub fn tree_of(child: &Entry) -> Vec<u32> {
    let mut pids = vec![0 as libc::pid_t; 1024];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    // SAFETY: the buffer has the size that is passed.
    let n = unsafe {
        libc::proc_listpgrppids(child.pid as libc::pid_t, pids.as_mut_ptr().cast(), bytes)
    };
    pids.truncate(n.max(0) as usize);
    let mut out: Vec<u32> = pids
        .into_iter()
        .filter(|p| *p > 0)
        .map(|p| p as u32)
        .collect();
    if !out.contains(&child.pid) {
        out.push(child.pid);
    }
    out
}
