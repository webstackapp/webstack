//! Runs a program with admin rights on Windows.

use std::ffi::OsStr;
use std::io::{Error, Result};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, HANDLE};
use windows_sys::Win32::Security::{
    GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcessToken, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::{
    SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, SW_SHOWNORMAL};

/// Shows one UAC dialog, waits for the end of the program and returns its
/// exit code. `window`: the program can show its window.
pub fn run(program: &Path, args: &str, window: bool) -> Result<u32> {
    let wide = |s: &OsStr| s.encode_wide().chain([0]).collect::<Vec<u16>>();
    let program = wide(program.as_os_str());
    let args = wide(args.as_ref());
    let verb = wide("runas".as_ref());
    // SAFETY: the strings end with NUL and live until the call returns. The
    // process handle is closed once.
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = program.as_ptr();
        info.lpParameters = args.as_ptr();
        info.nShow = if window { SW_SHOWNORMAL } else { SW_HIDE };
        if ShellExecuteExW(&mut info) == 0 {
            return Err(Error::last_os_error());
        }
        let mut code = 1;
        WaitForSingleObject(info.hProcess, INFINITE);
        let ok = GetExitCodeProcess(info.hProcess, &mut code);
        let error = Error::last_os_error();
        CloseHandle(info.hProcess);
        if ok == 0 { Err(error) } else { Ok(code) }
    }
}

/// This process has admin rights, so [`run`] shows no dialog.
pub fn is_elevated() -> bool {
    // SAFETY: the buffer has the size that is passed. The token handle is
    // closed once.
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let size = size_of::<TOKEN_ELEVATION>() as u32;
        let mut len = 0;
        let info = (&raw mut elevation).cast();
        let ok = GetTokenInformation(token, TokenElevation, info, size, &mut len);
        CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

/// The user closed the UAC dialog.
pub fn declined(e: &Error) -> bool {
    e.raw_os_error() == Some(ERROR_CANCELLED as i32)
}
