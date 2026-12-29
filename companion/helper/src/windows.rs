//! Windows has no helper. One UAC step gives the user the right to change the
//! hosts file.

use crate::hosts;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use webstack_rpc::{ErrorCode, HelperStatus, RpcError};
use webstack_supervisor::{access, elevate};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

/// `C:\Windows\System32`
pub fn system_folder() -> PathBuf {
    let mut buf = [0u16; 260];
    // SAFETY: the buffer has the size that is passed.
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return r"C:\Windows\System32".into();
    }
    OsString::from_wide(&buf[..n]).into()
}

/// The user has the grant if this process can open the file.
pub fn status() -> HelperStatus {
    let open = std::fs::OpenOptions::new().write(true).open(hosts::path());
    HelperStatus {
        installed: open.is_ok(),
        responding: open.is_ok(),
        ..Default::default()
    }
}

pub fn install(_data: Option<&Path>) -> Result<(), RpcError> {
    if status().installed {
        return Ok(());
    }
    icacls(&format!("/grant *{}:(M)", user_sid()?))
}

/// Removes the block and the grant.
pub fn uninstall(_data: Option<&Path>) -> Result<(), RpcError> {
    remove_hosts_block()?;
    remove_hosts_permission(false)
}

pub fn remove_hosts_block() -> Result<(), RpcError> {
    hosts::apply(&hosts::path(), &[])
        .map(|_| ())
        .map_err(|e| failed("cannot change the hosts file", e))
}

/// The user has the permission, and its removal shows a UAC dialog.
pub fn permission_needs_dialog() -> bool {
    status().installed && !elevate::is_elevated()
}

/// `silent`: fails if this needs a dialog.
pub fn remove_hosts_permission(silent: bool) -> Result<(), RpcError> {
    if !status().installed {
        return Ok(());
    }
    if silent && permission_needs_dialog() {
        let message = "the permission to change the hosts file needs a dialog";
        return Err(failed(message, "silent"));
    }
    icacls(&format!("/remove:g *{}", user_sid()?))
}

fn failed(message: &str, detail: impl ToString) -> RpcError {
    RpcError::new(ErrorCode::HelperFailed, message, Some(detail.to_string()))
}

/// Changes the rights on the hosts file. Shows one UAC dialog, with the name
/// of this Microsoft tool.
fn icacls(change: &str) -> Result<(), RpcError> {
    let program = system_folder().join("icacls.exe");
    let args = format!("\"{}\" {change}", hosts::path().display());
    match elevate::run(&program, &args, false) {
        Ok(0) => Ok(()),
        Ok(code) => Err(failed(
            "cannot change the rights on the hosts file",
            format!("icacls: exit code {code}"),
        )),
        Err(e) if elevate::declined(&e) => Err(RpcError::new(
            ErrorCode::Cancelled,
            "admin rights were not given",
            Some(e.to_string()),
        )),
        Err(e) => Err(failed("cannot ask for admin rights", e)),
    }
}

fn user_sid() -> Result<String, RpcError> {
    access::user_sid().map_err(|e| failed("cannot read the user", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_values() {
        assert!(system_folder().join("icacls.exe").exists());
        assert!(user_sid().unwrap().starts_with("S-1-5-"));
    }
}
