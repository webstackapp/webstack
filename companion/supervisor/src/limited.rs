//! Limited role: starts a program without administrator rights.
//!
//! The PostgreSQL server refuses to run as an administrator. A user can have
//! these rights all the time, for example if User Account Control is off. The
//! supervisor then starts the server through this role. `CreateProcessAsUserW`
//! needs a handle for each stream, so a small process with the streams of the
//! program is easier than a second way to start a child in the supervisor.

use crate::access::{Descriptor, check, user_sid, wide};
use std::ffi::{OsStr, OsString};
use std::io::Result;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::Security::{
    CheckTokenMembership, CreateRestrictedToken, CreateWellKnownSid, DISABLE_MAX_PRIVILEGE,
    GetSecurityDescriptorDacl, SID_AND_ATTRIBUTES, SetTokenInformation, TOKEN_ADJUST_DEFAULT,
    TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_QUERY, TokenDefaultDacl,
    WELL_KNOWN_SID_TYPE, WinBuiltinAdministratorsSid, WinBuiltinPowerUsersSid,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcessToken,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW, WaitForSingleObject,
};

/// Room for the longest SID, which is 68 bytes.
type Sid = [u32; 17];

fn group(kind: WELL_KNOWN_SID_TYPE) -> Result<Sid> {
    let mut sid: Sid = [0; 17];
    let mut len = size_of::<Sid>() as u32;
    // SAFETY: the buffer has the size that is passed.
    check(unsafe { CreateWellKnownSid(kind, null_mut(), sid.as_mut_ptr().cast(), &mut len) })?;
    Ok(sid)
}

/// This process has the rights of the group "Administrators".
pub fn is_admin() -> bool {
    let mut member = 0;
    group(WinBuiltinAdministratorsSid).is_ok_and(|mut sid| {
        // SAFETY: the SID is valid. Without a token, the call uses this process.
        unsafe { CheckTokenMembership(null_mut(), sid.as_mut_ptr().cast(), &mut member) != 0 }
    }) && member != 0
}

/// Runs the program with the streams, the folder and the environment of this
/// process, and returns its exit code.
pub fn run(args: &[OsString]) -> Result<u32> {
    let (program, _) = args
        .split_first()
        .ok_or_else(|| std::io::Error::other("no program"))?;
    let path = wide(Path::new(program).as_os_str());
    let mut line = command_line(args);
    // SAFETY: the texts end with 0 and live until the call returns. Each
    // handle is closed once.
    unsafe {
        let token = limited_token()?;
        let mut start: STARTUPINFOW = std::mem::zeroed();
        start.cb = size_of::<STARTUPINFOW>() as u32;
        start.dwFlags = STARTF_USESTDHANDLES;
        start.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        start.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        let mut process: PROCESS_INFORMATION = std::mem::zeroed();
        let started = check(CreateProcessAsUserW(
            token,
            path.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            0,
            null(),
            null(),
            &start,
            &mut process,
        ));
        CloseHandle(token);
        started?;
        CloseHandle(process.hThread);
        let mut code = 1;
        WaitForSingleObject(process.hProcess, INFINITE);
        let ended = check(GetExitCodeProcess(process.hProcess, &mut code));
        CloseHandle(process.hProcess);
        ended.map(|()| code)
    }
}

/// The token of this process without the groups of administrators.
fn limited_token() -> Result<HANDLE> {
    let mut groups = [
        group(WinBuiltinAdministratorsSid)?,
        group(WinBuiltinPowerUsersSid)?,
    ];
    let remove = groups.each_mut().map(|sid| SID_AND_ATTRIBUTES {
        Sid: sid.as_mut_ptr().cast(),
        Attributes: 0,
    });
    // By default, only administrators and the system have access to the
    // objects that the process of an administrator makes.
    let sddl = format!("D:(A;;GA;;;{})(A;;GA;;;SY)", user_sid()?);
    let access = Descriptor::new(&sddl)?;
    // SAFETY: each pointer is valid for its call. `acl` points into `access`.
    unsafe {
        let mut own: HANDLE = null_mut();
        let rights = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
        check(OpenProcessToken(GetCurrentProcess(), rights, &mut own))?;
        let mut token: HANDLE = null_mut();
        let made = check(CreateRestrictedToken(
            own,
            DISABLE_MAX_PRIVILEGE,
            remove.len() as u32,
            remove.as_ptr(),
            0,
            null(),
            0,
            null(),
            &mut token,
        ));
        CloseHandle(own);
        made?;
        let (mut present, mut acl, mut defaulted) = (0, null_mut(), 0);
        let set = check(GetSecurityDescriptorDacl(
            access.as_ptr(),
            &mut present,
            &mut acl,
            &mut defaulted,
        ))
        .and_then(|()| {
            let default = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
            let size = size_of::<TOKEN_DEFAULT_DACL>() as u32;
            check(SetTokenInformation(
                token,
                TokenDefaultDacl,
                (&raw const default).cast(),
                size,
            ))
        });
        if let Err(e) = set {
            CloseHandle(token);
            return Err(e);
        }
        Ok(token)
    }
}

/// One text with all arguments, which the C runtime of the program splits
/// again.
fn command_line(args: &[OsString]) -> Vec<u16> {
    let mut line = String::new();
    for arg in args {
        if !line.is_empty() {
            line.push(' ');
        }
        // The supervisor gets the arguments as JSON, so they are UTF-8.
        quote(&arg.to_string_lossy(), &mut line);
    }
    wide(OsStr::new(&line))
}

/// A backslash has a special meaning only before a quote.
fn quote(arg: &str, line: &mut String) {
    line.push('"');
    let mut slashes = 0;
    for c in arg.chars() {
        if c == '"' {
            line.extend(std::iter::repeat_n('\\', slashes + 1));
        }
        slashes = if c == '\\' { slashes + 1 } else { 0 };
        line.push(c);
    }
    line.extend(std::iter::repeat_n('\\', slashes));
    line.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes() {
        for (arg, wanted) in [
            ("", r#""""#),
            (r"C:\a b\c", r#""C:\a b\c""#),
            (r"C:\a b\", r#""C:\a b\\""#),
            (r#"a"b"#, r#""a\"b""#),
            (r#"a\"b"#, r#""a\\\"b""#),
        ] {
            let mut line = String::new();
            quote(arg, &mut line);
            assert_eq!(line, wanted);
        }
    }
}
