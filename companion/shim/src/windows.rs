//! Windows cannot replace a process. The shim starts the program in the same
//! console, waits for it, and returns its exit code (CLI-16).

use std::ffi::{OsStr, OsString};
use std::io::{Error, Result};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;
use std::ptr::null;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
use windows_sys::Win32::System::Environment::GetCommandLineW;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, GetStartupInfoW, INFINITE, PROCESS_INFORMATION,
    STARTUPINFOW, WaitForSingleObject,
};

pub fn run(file: &OsStr, first: &[String], args: &[OsString]) -> Result<i32> {
    // SAFETY: the handler has no state. Ctrl+C goes to all programs of the
    // console, and the program decides what to do.
    unsafe { SetConsoleCtrlHandler(Some(ignore), 1) };
    let script = Path::new(file)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    if script {
        // cmd.exe has its own rules for quotes, and the standard library knows them.
        let status = Command::new(file).args(first).args(args).status()?;
        return Ok(status.code().unwrap_or(1));
    }
    start(file, first)
}

unsafe extern "system" fn ignore(_event: u32) -> i32 {
    1
}

fn start(file: &OsStr, first: &[String]) -> Result<i32> {
    let mut line = Vec::new();
    for arg in [file].into_iter().chain(first.iter().map(OsStr::new)) {
        quote(arg, &mut line);
        line.push(u16::from(b' '));
    }
    // The program gets the exact text of the user.
    line.extend(rest(&own_line()));
    line.push(0);
    let file: Vec<u16> = file.encode_wide().chain([0]).collect();
    // SAFETY: the texts end with 0 and live until the call returns. The
    // handles are closed one time, or at the end of this process.
    unsafe {
        // The streams. The C runtime also gives more than three streams to a
        // child in this structure, for example a channel of Node.
        let mut info: STARTUPINFOW = std::mem::zeroed();
        GetStartupInfoW(&mut info);
        let mut process: PROCESS_INFORMATION = std::mem::zeroed();
        let started = CreateProcessW(
            file.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            0,
            null(),
            null(),
            &info,
            &mut process,
        );
        if started == 0 {
            return Err(Error::last_os_error());
        }
        CloseHandle(process.hThread);
        end_together(process.hProcess);
        let mut code = 1;
        WaitForSingleObject(process.hProcess, INFINITE);
        if GetExitCodeProcess(process.hProcess, &mut code) == 0 {
            return Err(Error::last_os_error());
        }
        CloseHandle(process.hProcess);
        Ok(code as i32)
    }
}

/// If something ends the shim, the program also ends. The programs that it
/// starts itself are not a part of this, so they can continue to run.
///
/// # Safety
/// The handle must be the handle of a process.
unsafe fn end_together(process: HANDLE) {
    // SAFETY: valid arguments. The job stays open until this process ends.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        // Without the limits, the job has no effect.
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            size,
        ) != 0
        {
            AssignProcessToJobObject(job, process);
        }
    }
}

fn own_line() -> Vec<u16> {
    // SAFETY: the text ends with 0 and lives as long as this process.
    unsafe {
        let start = GetCommandLineW();
        let len = (0..).take_while(|&i| *start.add(i) != 0).count();
        std::slice::from_raw_parts(start, len).to_vec()
    }
}

/// The command line after the name of the program. The C runtime reads the
/// name with these rules: a quote starts or ends a part that can have spaces.
fn rest(line: &[u16]) -> impl Iterator<Item = u16> {
    let mut quoted = false;
    let end = line.iter().position(|&c| {
        quoted ^= c == u16::from(b'"');
        !quoted && (c == u16::from(b' ') || c == u16::from(b'\t'))
    });
    let rest = &line[end.unwrap_or(line.len())..];
    let start = rest
        .iter()
        .position(|&c| c != u16::from(b' ') && c != u16::from(b'\t'));
    rest[start.unwrap_or(rest.len())..].iter().copied()
}

/// A backslash has a special meaning only before a quote.
fn quote(arg: &OsStr, line: &mut Vec<u16>) {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = b'\\' as u16;
    line.push(QUOTE);
    let mut slashes = 0;
    for c in arg.encode_wide() {
        if c == QUOTE {
            line.extend(std::iter::repeat_n(SLASH, slashes + 1));
        }
        slashes = if c == SLASH { slashes + 1 } else { 0 };
        line.push(c);
    }
    line.extend(std::iter::repeat_n(SLASH, slashes));
    line.push(QUOTE);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStringExt;

    #[test]
    fn keeps_the_text_of_the_user() {
        for (line, wanted) in [
            (r#"php -r "echo 1;""#, r#"-r "echo 1;""#),
            (r#""C:\a b\php.exe"  -v"#, "-v"),
            (r#""C:\a b"\php.exe x"#, "x"),
            ("php", ""),
        ] {
            let line: Vec<u16> = line.encode_utf16().collect();
            let rest: Vec<u16> = rest(&line).collect();
            assert_eq!(OsString::from_wide(&rest), wanted);
        }
    }

    #[test]
    fn quotes() {
        for (arg, wanted) in [
            (r"C:\a b\c", r#""C:\a b\c""#),
            (r"C:\a b\", r#""C:\a b\\""#),
            (r#"a\"b"#, r#""a\\\"b""#),
        ] {
            let mut line = Vec::new();
            quote(OsStr::new(arg), &mut line);
            assert_eq!(OsString::from_wide(&line), wanted);
        }
    }
}
