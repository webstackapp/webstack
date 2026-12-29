use super::{Exit, Launch, run_control_command};
use crate::state::{Entry, ProcInfo, Process};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use std::time::Duration;
use webstack_rpc::{DirectStop, StopMethod, StopSpec};
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
    TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, EVENT_MODIFY_STATE, GetCurrentProcess, GetProcessTimes,
    OpenEventW, OpenProcess, OpenThread, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE, QueryFullProcessImageNameW, ResumeThread, SetEvent, THREAD_SUSPEND_RESUME,
    TerminateProcess,
};

/// Time to connect to a port of the child.
const TCP_LIMIT: Duration = Duration::from_secs(1);
/// Seconds from 1601-01-01 (FILETIME) to 1970-01-01.
const EPOCH_OFFSET: u64 = 11_644_473_600;

/// Windows did not permit the program. Smart App Control gives the first code
/// for a program that it does not know (tested on Windows 11 26H2).
pub fn is_blocked(e: &std::io::Error) -> bool {
    use windows_sys::Win32::Foundation::{
        ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION, ERROR_SYSTEM_INTEGRITY_REPUTATION_MALICIOUS,
        ERROR_SYSTEM_INTEGRITY_REPUTATION_OFFLINE, ERROR_SYSTEM_INTEGRITY_REPUTATION_PUA,
        ERROR_SYSTEM_INTEGRITY_REPUTATION_UNATTAINABLE,
        ERROR_SYSTEM_INTEGRITY_REPUTATION_UNFRIENDLY_FILE,
    };
    matches!(
        e.raw_os_error().map(|code| code as u32),
        Some(
            ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION
                | ERROR_SYSTEM_INTEGRITY_REPUTATION_MALICIOUS
                | ERROR_SYSTEM_INTEGRITY_REPUTATION_OFFLINE
                | ERROR_SYSTEM_INTEGRITY_REPUTATION_PUA
                | ERROR_SYSTEM_INTEGRITY_REPUTATION_UNATTAINABLE
                | ERROR_SYSTEM_INTEGRITY_REPUTATION_UNFRIENDLY_FILE
        )
    )
}

struct Handle(HANDLE);

// SAFETY: a kernel handle can be used from every thread.
unsafe impl Send for Handle {}

impl Handle {
    fn new(h: HANDLE) -> std::io::Result<Handle> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Handle(h))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: this value owns the handle.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

/// A new job that kills its processes when its last handle closes.
fn new_job() -> std::io::Result<Handle> {
    // SAFETY: valid arguments; results are checked.
    unsafe {
        let job = Handle::new(CreateJobObjectW(std::ptr::null(), std::ptr::null()))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

/// Puts the supervisor in a job of its own. When the supervisor
/// dies, Windows closes the handle and ends every process of the job.
pub fn init() {
    let result = new_job().and_then(|job| {
        // SAFETY: both handles are valid.
        if unsafe { AssignProcessToJobObject(job.0, GetCurrentProcess()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        // The handle stays open for the life of the process.
        std::mem::forget(job);
        Ok(())
    });
    if let Err(e) = result {
        log_line!("supervisor: no job for the supervisor: {e}");
    }
}

/// A started child in its own nested job.
pub struct Proc {
    pid: u32,
    job: Handle,
    pub(super) launch: Launch,
    /// Open for as long as the child runs.
    _stdin: Option<ChildStdin>,
}

/// Waits for the end of a child, on its own thread.
pub struct Waiter {
    child: Child,
}

pub struct Spawned {
    pub proc: Proc,
    pub waiter: Waiter,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

impl Proc {
    /// The child starts suspended and runs only when it is in its job, so no
    /// grandchild can escape.
    pub fn spawn(launch: Launch) -> std::io::Result<Spawned> {
        let job = new_job()?;
        let limited = launch.limited && crate::limited::is_admin();
        let mut cmd = if limited {
            let mut cmd = launch.command(&std::env::current_exe()?);
            cmd.arg("limited").arg(&launch.program);
            cmd
        } else {
            launch.command(&launch.program)
        };
        if launch.shell {
            // cmd.exe has its own rules for quotes.
            launch.args.iter().for_each(|a| {
                cmd.raw_arg(a);
            });
        } else {
            cmd.args(&launch.args);
        }
        cmd.stdin(launch.stdin()?);
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut child = cmd.spawn()?;
        // SAFETY: both handles are valid.
        let assigned =
            unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) } != 0;
        let started = if assigned {
            resume(child.id())
        } else {
            Err(std::io::Error::last_os_error())
        };
        if let Err(e) = started {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        Ok(Spawned {
            proc: Proc {
                pid: child.id(),
                job,
                launch,
                _stdin: child.stdin.take(),
            },
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            waiter: Waiter { child },
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn guard_pid(&self) -> Option<u32> {
        None
    }

    pub fn job_pids(&self) -> Vec<u32> {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32, then the pids.
        const MAX: usize = 256;
        #[repr(C)]
        struct List {
            assigned: u32,
            in_list: u32,
            pids: [usize; MAX],
        }
        let mut list = List {
            assigned: 0,
            in_list: 0,
            pids: [0; MAX],
        };
        // SAFETY: the buffer has the size that is passed. With more processes
        // than MAX the call fails, but it still fills the list.
        unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectBasicProcessIdList,
                (&raw mut list).cast(),
                std::mem::size_of::<List>() as u32,
                std::ptr::null_mut(),
            );
        }
        let n = (list.in_list as usize).min(MAX);
        list.pids[..n].iter().map(|p| *p as u32).collect()
    }

    pub fn stop(&self, spec: &StopSpec) {
        if let Some(direct) = &spec.direct {
            match self.stop_direct(direct) {
                Ok(()) => return,
                Err(e) => log_line!("supervisor: no direct stop of {}: {e}", self.pid),
            }
        }
        let asked = match spec.method {
            StopMethod::Command => {
                run_control_command(self.launch.control_command(&spec.argv, &spec.env, self.pid))
            }
            StopMethod::Event => self.set_event(spec.event.as_deref()),
            StopMethod::Terminate | StopMethod::Signal => false,
        };
        if !asked {
            self.kill();
        }
    }

    /// Stops the child without a stop program.
    fn stop_direct(&self, how: &DirectStop) -> std::io::Result<()> {
        const SIGINT: u8 = 2;
        let pids = self.job_pids();
        let not_found = || std::io::Error::from(std::io::ErrorKind::NotFound);
        match how {
            DirectStop::Event { name } => {
                let mut found = Err(not_found());
                for pid in pids {
                    if set_event(&name.replace("{pid}", &pid.to_string())).is_ok() {
                        found = Ok(());
                    }
                }
                found
            }
            DirectStop::Postgres { pid_file } => {
                let text = std::fs::read_to_string(pid_file)?;
                let pid = text.lines().next().and_then(|l| l.trim().parse().ok());
                // An old file can have the pid of a different program.
                let pid = pid.filter(|p| pids.contains(p)).ok_or_else(not_found)?;
                let mut pipe = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(format!(r"\\.\pipe\pgsignal_{pid}"))?;
                pipe.write_all(&[SIGINT])?;
                // The server sends the byte back.
                pipe.read_exact(&mut [0])
            }
            DirectStop::Tcp { address, text } => {
                let address = address.parse().map_err(std::io::Error::other)?;
                TcpStream::connect_timeout(&address, TCP_LIMIT)?.write_all(text.as_bytes())
            }
        }
    }

    pub fn kill(&self) {
        // SAFETY: the job handle is valid.
        unsafe {
            TerminateJobObject(self.job.0, 1);
        }
    }
}

impl Proc {
    pub(super) fn signal_main(&self, _name: Option<&str>) -> bool {
        false
    }

    pub(super) fn set_event(&self, name: Option<&str>) -> bool {
        let Some(name) = name else { return false };
        let name = name.replace("{pid}", &self.pid.to_string());
        match set_event(&name) {
            Ok(()) => true,
            Err(e) => {
                log_line!("supervisor: cannot open the event {name}: {e}");
                false
            }
        }
    }
}

impl Waiter {
    pub fn wait(mut self) -> Exit {
        Exit {
            code: self.child.wait().ok().and_then(|st| st.code()),
            signal: None,
        }
    }
}

/// Resumes the threads of a process that started suspended. `std` does not
/// give the handle of the main thread, so this finds it by pid.
fn resume(pid: u32) -> std::io::Result<()> {
    // SAFETY: valid arguments; results are checked.
    unsafe {
        let snapshot = Handle::new(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut resumed = false;
        let mut more = Thread32First(snapshot.0, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = Handle::new(OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID))?;
                if ResumeThread(thread.0) == u32::MAX {
                    return Err(std::io::Error::last_os_error());
                }
                resumed = true;
            }
            more = Thread32Next(snapshot.0, &mut entry) != 0;
        }
        if resumed {
            Ok(())
        } else {
            Err(std::io::Error::other("the new process has no thread"))
        }
    }
}

fn set_event(name: &str) -> std::io::Result<()> {
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    // SAFETY: the name ends with NUL; the handle is checked.
    unsafe {
        let event = Handle::new(OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr()))?;
        if SetEvent(event.0) == 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn reap_orphans(_known: impl Fn(u32) -> bool) {}

pub fn proc_info(pid: u32) -> Option<ProcInfo> {
    // SAFETY: the buffers have the sizes that are passed; results are checked.
    unsafe {
        let process = Handle::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)).ok()?;
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut ended, mut kernel, mut user) = (zero, zero, zero, zero);
        if GetProcessTimes(process.0, &mut created, &mut ended, &mut kernel, &mut user) == 0 {
            return None;
        }
        // An ended process stays visible while a handle to it is open.
        if ended.dwLowDateTime != 0 || ended.dwHighDateTime != 0 {
            return None;
        }
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        let mut path = vec![0u16; 32_768];
        let mut len = path.len() as u32;
        if QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, path.as_mut_ptr(), &mut len)
            == 0
        {
            return None;
        }
        Some(ProcInfo {
            start_time: (ticks / 10_000_000).saturating_sub(EPOCH_OFFSET),
            exe: String::from_utf16(&path[..len as usize]).ok()?.into(),
        })
    }
}

pub fn processes() -> Vec<Process> {
    let mut out = Vec::new();
    each_process(|e| {
        out.push(Process {
            pid: e.th32ProcessID,
            parent: e.th32ParentProcessID,
        })
    });
    out
}

/// The name of the program file. It also works for a service, which this user
/// cannot open.
pub fn process_name(pid: u32) -> Option<String> {
    let mut name = None;
    each_process(|e| {
        if e.th32ProcessID == pid {
            let len = e.szExeFile.iter().position(|c| *c == 0);
            let text = &e.szExeFile[..len.unwrap_or(e.szExeFile.len())];
            name = Some(String::from_utf16_lossy(text));
        }
    });
    name.filter(|n| !n.is_empty())
}

fn each_process(mut f: impl FnMut(&PROCESSENTRY32W)) {
    // SAFETY: the entry has its size, and the handle is checked.
    unsafe {
        let Ok(snapshot) = Handle::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) else {
            return;
        };
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot.0, &mut entry);
        while more != 0 {
            f(&entry);
            more = Process32NextW(snapshot.0, &mut entry);
        }
    }
}

/// The processes of the job of a child of the last run.
pub fn tree_of(child: &Entry) -> Vec<u32> {
    let mut pids = child.job_pids.clone();
    if !pids.contains(&child.pid) {
        pids.push(child.pid);
    }
    pids
}

/// Windows has no general way to ask a process to stop, so this ends it.
pub fn stop_pid(pid: u32, _kill: bool) {
    // SAFETY: the handle is checked.
    unsafe {
        if let Ok(process) = Handle::new(OpenProcess(PROCESS_TERMINATE, 0, pid)) {
            TerminateProcess(process.0, 1);
        }
    }
}
