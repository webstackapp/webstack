//! The `Path` of the user in the registry. The one of the system stays as it
//! is, because a change needs administrator rights.

use crate::Folders;
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use std::ptr::null_mut;
use webstack_rpc::{PathState, PathStatus};
use webstack_shim::search::same;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS, HANDLE, WIN32_ERROR,
};
use windows_sys::Win32::Security::{TOKEN_DUPLICATE, TOKEN_QUERY};
use windows_sys::Win32::System::Environment::{
    CreateEnvironmentBlock, DestroyEnvironmentBlock, ExpandEnvironmentStringsW,
};
use windows_sys::Win32::System::Registry::{
    HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
};

const KEY: &str = "Environment";
const VALUE: &str = "Path";

pub fn status(folders: &Folders, commands: &[String]) -> Result<PathStatus, String> {
    let mut status = PathStatus {
        state: PathState::Off,
        files: Vec::new(),
        before: Vec::new(),
    };
    let entries = UserPath::read(KEY)?.entries;
    let Some(place) = entries.iter().position(|e| is(e, &folders.shims)) else {
        return Ok(status);
    };
    status.before = folders.before(commands, &new_terminal_path()?);
    status.state = if place > 0 && !status.before.is_empty() {
        PathState::Changed
    } else {
        PathState::On
    };
    Ok(status)
}

pub fn install(folders: &Folders) -> Result<(), String> {
    change(KEY, |entries| add(entries, folders))
}

pub fn remove(folders: &Folders) -> Result<(), String> {
    change(KEY, |entries| without(entries, folders))
}

/// For the uninstaller.
pub fn remove_from_windows(data: &Path) -> Result<(), String> {
    remove(&Folders::new(data))
}

fn change(key: &str, new: impl Fn(&[OsString]) -> Vec<OsString>) -> Result<(), String> {
    let mut path = UserPath::read(key)?;
    let entries = new(&path.entries);
    if entries == path.entries {
        return Ok(());
    }
    path.entries = entries;
    path.write(key)?;
    tell_programs();
    Ok(())
}

fn add(entries: &[OsString], folders: &Folders) -> Vec<OsString> {
    let own = [&folders.shims, &folders.npm].map(|f| f.clone().into_os_string());
    own.into_iter().chain(without(entries, folders)).collect()
}

fn without(entries: &[OsString], folders: &Folders) -> Vec<OsString> {
    let own = |e: &OsString| is(e, &folders.shims) || is(e, &folders.npm);
    entries.iter().filter(|e| !own(e)).cloned().collect()
}

/// An entry can have variables, such as `%USERPROFILE%`.
fn is(entry: &OsStr, folder: &Path) -> bool {
    !entry.is_empty() && same(Path::new(&expand(entry)), folder)
}

struct UserPath {
    /// The exact text between the semicolons. The entries of other programs
    /// must stay as they are.
    entries: Vec<OsString>,
    /// With or without variables.
    kind: u32,
}

const SEMICOLON: u16 = b';' as u16;

impl UserPath {
    fn read(key: &str) -> Result<UserPath, String> {
        let (key, value) = (wide(key), wide(VALUE));
        let mut text: Vec<u16> = Vec::new();
        let mut kind = REG_EXPAND_SZ;
        loop {
            let mut size = (text.len() * 2) as u32;
            let buffer = if text.is_empty() {
                null_mut()
            } else {
                text.as_mut_ptr().cast()
            };
            // SAFETY: valid texts, and a buffer with this size.
            let result = unsafe {
                RegGetValueW(
                    HKEY_CURRENT_USER,
                    key.as_ptr(),
                    value.as_ptr(),
                    RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND,
                    &mut kind,
                    buffer,
                    &mut size,
                )
            };
            let len = size as usize / 2;
            match result {
                ERROR_FILE_NOT_FOUND => {
                    return Ok(UserPath {
                        entries: Vec::new(),
                        kind: REG_EXPAND_SZ,
                    });
                }
                ERROR_SUCCESS if !text.is_empty() => {
                    text.truncate(len);
                    break;
                }
                // The first call gives the size. The value can grow after it.
                ERROR_SUCCESS | ERROR_MORE_DATA => {
                    text.resize(len.max(1), 0);
                }
                e => return Err(error("read", e)),
            }
        }
        let end = text.iter().position(|&c| c == 0).unwrap_or(text.len());
        let entries = match &text[..end] {
            [] => Vec::new(),
            text => text
                .split(|&c| c == SEMICOLON)
                .map(OsString::from_wide)
                .collect(),
        };
        Ok(UserPath { entries, kind })
    }

    fn write(&self, key: &str) -> Result<(), String> {
        let (key, value) = (wide(key), wide(VALUE));
        let text = self.entries.join(OsStr::new(";"));
        // SAFETY: valid texts that end with 0, with their size in bytes.
        let result = unsafe {
            if text.is_empty() {
                RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr())
            } else {
                let text = wide(&text);
                let kind = if self.kind == REG_SZ {
                    REG_SZ
                } else {
                    REG_EXPAND_SZ
                };
                let size = (text.len() * 2) as u32;
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    key.as_ptr(),
                    value.as_ptr(),
                    kind,
                    text.as_ptr().cast(),
                    size,
                )
            }
        };
        match result {
            ERROR_SUCCESS => Ok(()),
            e => Err(error("change", e)),
        }
    }
}

fn error(what: &str, code: WIN32_ERROR) -> String {
    let why = std::io::Error::from_raw_os_error(code as i32);
    format!("cannot {what} the Path of the user: {why}")
}

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

fn expand(text: &OsStr) -> OsString {
    let source = wide(text);
    // SAFETY: a valid text, and a buffer with this size.
    unsafe {
        let len = ExpandEnvironmentStringsW(source.as_ptr(), null_mut(), 0);
        let mut result = vec![0; len as usize];
        let len = ExpandEnvironmentStringsW(source.as_ptr(), result.as_mut_ptr(), len);
        match len as usize {
            0 => text.to_os_string(),
            len => OsString::from_wide(&result[..len.min(result.len()) - 1]),
        }
    }
}

/// Explorer reads the variables again, so new terminals have the change.
fn tell_programs() {
    let area = wide(KEY);
    // SAFETY: the text lives until the call returns.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            area.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            1000,
            null_mut(),
        );
    }
}

/// Windows makes it from the `Path` of the system and that of the user. This
/// process has the old one.
fn new_terminal_path() -> Result<OsString, String> {
    let fail = || {
        let why = std::io::Error::last_os_error();
        format!("cannot read the variables of a new terminal: {why}")
    };
    // SAFETY: the block is a list of texts that end with 0, and the list also
    // ends with 0. The handle and the block are closed one time.
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_DUPLICATE,
            &mut token,
        ) == 0
        {
            return Err(fail());
        }
        let mut block = null_mut();
        let made = CreateEnvironmentBlock(&mut block, token, 0);
        let result = if made == 0 { Err(fail()) } else { Ok(()) };
        CloseHandle(token);
        result?;
        let mut path = OsString::new();
        let mut next: *const u16 = block.cast();
        while *next != 0 {
            let len = (0..).take_while(|&i| *next.add(i) != 0).count();
            let line = OsString::from_wide(std::slice::from_raw_parts(next, len));
            let text = line.to_string_lossy();
            if text
                .get(..5)
                .is_some_and(|name| name.eq_ignore_ascii_case("path="))
            {
                path = OsString::from_wide(std::slice::from_raw_parts(next.add(5), len - 5));
            }
            next = next.add(len + 1);
        }
        DestroyEnvironmentBlock(block);
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_ANY, RegDeleteTreeW};

    fn folders() -> Folders {
        Folders::new(Path::new(r"C:\Webstack"))
    }

    fn texts(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    /// Not the real `Path`.
    struct TestKey(String);

    impl TestKey {
        fn new(name: &str) -> TestKey {
            TestKey(format!(
                r"Software\Webstack test {} {name}",
                std::process::id()
            ))
        }
        fn write(&self, entries: &[&str], kind: u32) {
            let entries = texts(entries);
            UserPath { entries, kind }.write(&self.0).unwrap();
        }
    }

    impl Drop for TestKey {
        fn drop(&mut self) {
            // SAFETY: a valid text.
            unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(&self.0).as_ptr()) };
        }
    }

    #[test]
    fn keeps_the_other_entries() {
        for kind in [REG_SZ, REG_EXPAND_SZ] {
            let key = TestKey::new(&kind.to_string());
            let old = [r"%USERPROFILE%\bin", "", r#""C:\a b""#, ""];
            key.write(&old, kind);
            change(&key.0, |e| add(e, &folders())).unwrap();
            let path = UserPath::read(&key.0).unwrap();
            let own = [r"C:\Webstack\shims", r"C:\Webstack\npm"];
            assert_eq!(path.entries, texts(&[&own[..], &old].concat()));
            assert_eq!(path.kind, kind);
            change(&key.0, |e| without(e, &folders())).unwrap();
            assert_eq!(UserPath::read(&key.0).unwrap().entries, texts(&old));
        }
    }

    #[test]
    fn works_without_a_path() {
        let key = TestKey::new("empty");
        change(&key.0, |e| add(e, &folders())).unwrap();
        assert_eq!(UserPath::read(&key.0).unwrap().entries.len(), 2);
        change(&key.0, |e| without(e, &folders())).unwrap();
        assert!(UserPath::read(&key.0).unwrap().entries.is_empty());
    }

    #[test]
    fn knows_its_entries_in_each_form() {
        // SAFETY: only this test uses this variable.
        unsafe { std::env::set_var("WEBSTACK_TEST_ROOT", r"C:\Webstack") };
        let old = texts(&[
            r"c:\WEBSTACK\Shims\",
            r"%WEBSTACK_TEST_ROOT%\npm",
            r"C:\Webstack2\shims",
        ]);
        assert_eq!(without(&old, &folders()), old[2..]);
        assert_eq!(add(&old, &folders()).len(), 3);
    }

    /// A program in the `Path` of the system comes before a shim.
    #[test]
    fn the_system_comes_first() {
        let key = wide(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
        let mut text = vec![0u16; 32_768];
        let mut size = (text.len() * 2) as u32;
        // SAFETY: valid texts, and a buffer with this size.
        let result = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                wide(VALUE).as_ptr(),
                RRF_RT_ANY,
                null_mut(),
                text.as_mut_ptr().cast(),
                &mut size,
            )
        };
        assert_eq!(result, ERROR_SUCCESS);
        let end = text.iter().position(|&c| c == 0).unwrap();
        let system = String::from_utf16_lossy(&text[..end]).to_lowercase();
        let path = new_terminal_path().unwrap();
        let path = path.to_string_lossy().to_lowercase();
        assert!(
            path.starts_with(system.trim_end_matches(';')),
            "{path}\n{system}"
        );
    }
}
