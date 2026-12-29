//! The user side of the helper: requests to the service, and the root step
//! with its admin dialog.

use crate::proto::{self, Answer, CaAnswer, Fault, FaultCode, PortsAnswer, Request, VersionAnswer};
use crate::{setup, sockets};
use serde::de::DeserializeOwned;
use std::io::Write;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use webstack_rpc::{ErrorCode, HelperStatus, HostsEntry, RpcError};

const TIMEOUT: Duration = Duration::from_secs(10);
/// The tools for the CA store can take some seconds.
const LONG_TIMEOUT: Duration = Duration::from_secs(120);

/// Adds the CA to the system store and the Firefox policy (Linux). It
/// replaces an older one. Returns the names of the stores.
pub fn ca_install(pem: &str) -> Result<Vec<String>, RpcError> {
    let request = Request::CaInstall { pem: pem.into() };
    let answer: CaAnswer = call(&request, LONG_TIMEOUT)?.0;
    Ok(answer.stores)
}

/// Removes the CA that `ca_install` added, if there is one.
pub fn ca_remove() -> Result<(), RpcError> {
    call::<serde_json::Value>(&Request::CaRemove {}, LONG_TIMEOUT).map(|_| ())
}

pub(crate) fn hosts_set(entries: Vec<HostsEntry>) -> Result<(), RpcError> {
    call::<serde_json::Value>(&Request::HostsSet { entries }, TIMEOUT).map(|_| ())
}

/// Opens ports 80 and 443. Returns address, port and socket.
pub(crate) fn ports_bind(ports: Vec<u16>) -> Result<Vec<sockets::Open>, RpcError> {
    let (answer, fds): (PortsAnswer, _) = call(&Request::PortsBind { ports }, TIMEOUT)?;
    if answer.map.len() != fds.len() || answer.map.iter().enumerate().any(|(i, m)| m.fd != i) {
        return Err(failed("the helper sent a wrong port map", None));
    }
    let sockets = answer.map.into_iter().zip(fds);
    Ok(sockets.map(|(m, fd)| (m.addr, m.port, fd)).collect())
}

/// The program that has the port. An older helper does not know the request.
#[cfg(target_os = "macos")]
pub(crate) fn port_program(port: u16) -> Option<(u32, String)> {
    let (answer, _) = call::<proto::ProgramAnswer>(&Request::PortProgram { port }, TIMEOUT).ok()?;
    answer.pid.zip(answer.program)
}

pub(crate) fn status() -> HelperStatus {
    let mut status = HelperStatus {
        installed: setup::installed(),
        ..Default::default()
    };
    match call::<VersionAnswer>(&Request::Version {}, TIMEOUT) {
        Ok((answer, _)) => {
            status.installed = true;
            status.responding = true;
            status.outdated = answer.version != crate::VERSION;
            status.version = Some(answer.version);
        }
        Err(e) if e.message == OTHER_USER => status.other_user = true,
        Err(e) if status.installed => status.detail = Some(e.data.detail.unwrap_or(e.message)),
        Err(_) => {}
    }
    status
}

fn call<T: DeserializeOwned>(
    request: &Request,
    timeout: Duration,
) -> Result<(T, Vec<OwnedFd>), RpcError> {
    let mut stream = UnixStream::connect(proto::SOCKET).map_err(|e| {
        RpcError::new(
            ErrorCode::HelperMissing,
            "the helper is not installed or does not run",
            // The message says it already.
            (e.kind() != std::io::ErrorKind::NotFound).then(|| e.to_string()),
        )
    })?;
    let mut work = || -> std::io::Result<(Vec<u8>, Vec<OwnedFd>)> {
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        // The helper refuses another user before it reads the request, so its
        // answer matters more than an error here.
        let sent = proto::write_frame(&mut stream, request);
        let mut header = [0; 4];
        let fds =
            sockets::receive(&mut stream, &mut header).map_err(|e| sent.err().unwrap_or(e))?;
        Ok((proto::read_body(&mut stream, header)?, fds))
    };
    let (body, fds) =
        work().map_err(|e| failed("the helper does not answer", Some(e.to_string())))?;
    let wrong =
        |e: serde_json::Error| failed("the helper sent a wrong answer", Some(e.to_string()));
    match serde_json::from_slice(&body).map_err(wrong)? {
        Answer::Ok(value) => Ok((serde_json::from_value(value).map_err(wrong)?, fds)),
        Answer::Error { error } => Err(fault(error)),
    }
}

const OTHER_USER: &str = "the helper belongs to another user";

fn fault(f: Fault) -> RpcError {
    let (code, message) = match f.code {
        FaultCode::Forbidden => {
            return RpcError::new(ErrorCode::HelperMissing, OTHER_USER, None);
        }
        FaultCode::Invalid => (ErrorCode::InvalidParams, "the helper refused the values"),
        FaultCode::PortInUse => (ErrorCode::PortInUse, "a port is in use"),
        FaultCode::NotSupported => (ErrorCode::NotSupported, "not available on this platform"),
        FaultCode::Failed => (ErrorCode::HelperFailed, "the helper could not do this"),
    };
    RpcError::new(code, message, Some(f.message))
}

fn failed(message: &str, detail: Option<String>) -> RpcError {
    RpcError::new(ErrorCode::HelperFailed, message, detail)
}

/// Installs or updates the helper. Shows one admin dialog and waits for it.
pub(crate) fn install(data: Option<&Path>) -> Result<(), RpcError> {
    // SAFETY: plain syscall.
    let uid = unsafe { libc::getuid() };
    root_step(data, &["install", "--uid", &uid.to_string()])?;
    wait_until(|| {
        let s = status();
        s.responding && !s.outdated
    })
}

/// Removes the helper and all its changes. A helper that answers does this
/// with no dialog.
pub(crate) fn uninstall(data: Option<&Path>) -> Result<(), RpcError> {
    match call::<serde_json::Value>(&Request::Uninstall {}, LONG_TIMEOUT) {
        Ok(_) => {}
        Err(_) if !setup::installed() => return Ok(()),
        Err(_) => root_step(data, &["uninstall"])?,
    }
    wait_until(|| !status().installed)
}

fn wait_until(done: impl Fn() -> bool) -> Result<(), RpcError> {
    let end = Instant::now() + TIMEOUT;
    while !done() {
        if Instant::now() > end {
            let detail = status().detail;
            return Err(failed("the helper did not start or stop in time", detail));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

/// A copy of this program. Root cannot read an AppImage mount, and on macOS
/// root cannot run a file from folders such as Downloads.
struct Copy {
    folder: PathBuf,
}

impl Copy {
    fn new(data: Option<&Path>) -> std::io::Result<Self> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        let parent = copy_folder(data);
        std::fs::create_dir_all(&parent)?;
        let folder = parent.join(format!("helper-setup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::DirBuilder::new().mode(0o700).create(&folder)?;
        let copy = Copy { folder };
        let bytes = std::fs::read(std::env::current_exe()?)?;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(copy.program())?
            .write_all(&bytes)?;
        Ok(copy)
    }

    fn program(&self) -> PathBuf {
        self.folder.join("webstack-helper")
    }
}

/// The user can select a data folder that root cannot use on macOS, for example
/// on an external disk. The usual folder is always there.
fn copy_folder(data: Option<&Path>) -> PathBuf {
    let usual = std::env::var_os("HOME")
        .filter(|_| cfg!(target_os = "macos"))
        .map(|home| Path::new(&home).join("Library/Application Support/Webstack"));
    let data = usual.as_deref().or(data);
    data.map_or_else(std::env::temp_dir, |d| d.join("run"))
}

impl Drop for Copy {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

fn root_step(data: Option<&Path>, args: &[&str]) -> Result<(), RpcError> {
    // The policy of the package gives the dialog a clear text.
    #[cfg(not(target_os = "macos"))]
    if let Some(program) = setup::packaged().filter(|p| same_version(p)) {
        return ask_admin(program, args);
    }
    let copy = Copy::new(data)
        .map_err(|e| failed("cannot copy the helper program", Some(e.to_string())))?;
    ask_admin(&copy.program(), args)
}

#[cfg(not(target_os = "macos"))]
fn same_version(program: &Path) -> bool {
    let out = Command::new(program).arg("--version").output();
    out.is_ok_and(|o| {
        String::from_utf8_lossy(&o.stdout).trim() == format!("webstack {}", crate::VERSION)
    })
}

/// Runs the program as root with the admin dialog of the system.
#[cfg(target_os = "macos")]
fn ask_admin(program: &Path, args: &[&str]) -> Result<(), RpcError> {
    // The values are arguments of the script and get quotes from the system,
    // so they cannot change the command.
    const SCRIPT: &str = r#"on run argv
  set command to ""
  repeat with a in argv
    set command to command & quoted form of a & " "
  end repeat
  do shell script command with prompt "Webstack sets up its helper for the hosts file and ports 80 and 443." with administrator privileges
end run"#;
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args(["-e", SCRIPT]).arg(program).args(args);
    let (_, text) = output(cmd)?;
    match text {
        None => Ok(()),
        // errAEUserCanceled
        Some(t) if t.contains("(-128)") => Err(cancelled(t)),
        Some(t) => Err(failed("the setup of the helper failed", Some(t))),
    }
}

#[cfg(not(target_os = "macos"))]
fn ask_admin(program: &Path, args: &[&str]) -> Result<(), RpcError> {
    let mut cmd = Command::new("/usr/bin/pkexec");
    // A dialog, never a question on a terminal.
    cmd.arg("--disable-internal-agent").arg(program).args(args);
    let (code, text) = output(cmd)?;
    match (code, text) {
        (_, None) => Ok(()),
        (Some(code), Some(t)) if refused(code, &t) => Err(cancelled(t)),
        (_, Some(t)) => Err(failed("the setup of the helper failed", Some(t))),
    }
}

/// The user closed the dialog of `pkexec`, or gave no correct password. The
/// dialog of KDE does not tell `pkexec` that the user closed it, so the code is
/// then 127, as for other errors.
#[cfg(not(target_os = "macos"))]
fn refused(code: i32, text: &str) -> bool {
    code == 126 || (code == 127 && text.contains("Not authorized"))
}

/// Exit code, and the error text if the program failed.
fn output(mut cmd: Command) -> Result<(Option<i32>, Option<String>), RpcError> {
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| {
        let name = cmd.get_program().to_string_lossy().into_owned();
        failed("cannot ask for admin rights", Some(format!("{name}: {e}")))
    })?;
    let text = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Ok((out.status.code(), (!out.status.success()).then_some(text)))
}

fn cancelled(detail: String) -> RpcError {
    RpcError::new(
        ErrorCode::Cancelled,
        "admin rights were not given",
        Some(detail),
    )
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::refused;

    #[test]
    fn knows_that_the_user_closed_the_dialog() {
        let kde = "Error executing command as another user: Not authorized\n\nThis incident has been reported.";
        assert!(refused(
            126,
            "Error executing command as another user: Request dismissed"
        ));
        assert!(refused(127, kde));
        let no_agent = "Error executing command as another user: No authentication agent found.";
        assert!(!refused(127, no_agent));
        assert!(!refused(1, kde));
    }
}
