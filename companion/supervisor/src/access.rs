//! Access rights of folders on Windows.
//!
//! `C:\Webstack` is in a folder where each user of the computer can
//! make and change files, and new folders inherit that. Webstack runs
//! programs from its data folder, so only the user, the administrators and
//! the system can have access to it.

use std::ffi::{OsStr, c_void};
use std::fs::{self, File, OpenOptions};
use std::io::{Error, ErrorKind, Result};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, GetDriveTypeW, GetVolumeInformationW,
    GetVolumePathNameW, READ_CONTROL,
};
use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::System::WindowsProgramming::DRIVE_REMOTE;

/// The groups "Administrators" and "SYSTEM". A program with admin rights can
/// change each folder, so their files are not a risk.
const TRUSTED: [&str; 2] = ["S-1-5-32-544", "S-1-5-18"];

/// Full access for the user and the system, also for new files, and nothing
/// from the parent folder.
pub fn restrict(dir: &Path) -> Result<()> {
    let sddl = format!("D:P(A;OICI;FA;;;{})(A;OICI;FA;;;SY)", user_sid()?);
    set(dir, &Descriptor::new(&sddl)?, true)
}

/// Makes the data folder, or makes an existing one safe. The error is a text
/// for the user.
pub fn data_folder(dir: &Path) -> std::result::Result<(), String> {
    let name = dir.display();
    let user = user_sid().map_err(|e| format!("Windows does not tell who the user is. {e}"))?;
    let failed = |e: Error| format!("Webstack cannot set the access rights of {name}. {e}");
    check_drive(dir)?;
    let sddl = format!("O:{user}D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)");
    let wanted = Descriptor::new(&sddl).map_err(failed)?;
    if create(dir, &wanted).map_err(|e| format!("Webstack cannot make the folder {name}. {e}"))? {
        return Ok(());
    }

    let mine = |sid: &str| sid == user || TRUSTED.contains(&sid);
    let mut rights = String::new();
    // A link to a folder has its own owner, who can change where it goes.
    for follow in [false, true] {
        let found = open(dir, follow).and_then(|f| {
            let is_dir = f.metadata()?.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0;
            Ok((is_dir, Descriptor::of(&f)?))
        });
        let (is_dir, now) = match found {
            Ok(found) => found,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(foreign_folder(dir)),
            Err(e) => return Err(format!("Webstack cannot open the folder {name}. {e}")),
        };
        if !is_dir {
            return Err(format!("{name} is not a folder."));
        }
        if !mine(&now.owner().map_err(failed)?) {
            return Err(foreign_folder(dir));
        }
        rights = now.rights().map_err(failed)?;
    }
    if rights == wanted.rights().map_err(failed)? {
        return Ok(());
    }

    // Until now, other users could add files. First no new ones, then a check.
    set(dir, &wanted, true).map_err(failed)?;
    let checked = foreign_file(dir, &mine);
    let problem = match checked {
        Ok(None) => return Ok(()),
        Ok(Some(file)) => format!(
            "A different user of this computer made {}, so the content of {name} is possibly not safe. Delete this file or folder, and start Webstack again.",
            file.display()
        ),
        Err(e) => failed(e),
    };
    // The next start must do this check again.
    let _ = Descriptor::new("D:").and_then(|empty| set(dir, &empty, false));
    Err(problem)
}

/// Webstack runs programs from this folder, so it must be on a drive of this
/// computer that keeps access lists. FAT and exFAT ignore them with no error.
fn check_drive(dir: &Path) -> std::result::Result<(), String> {
    let name = dir.display();
    let unknown = |e: Error| format!("Webstack cannot find the drive of {name}. {e}");
    // The folder can be a link to a different drive.
    let real = dir.ancestors().find_map(|p| p.canonicalize().ok());
    let real = real.as_deref().unwrap_or(dir);
    let network = matches!(
        real.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
    );
    let path = wide(real.as_os_str());
    let mut root = [0u16; 1024];
    let mut flags = 0;
    let remote = || {
        format!(
            "The folder {name} is on the network. Webstack needs a folder on a drive of this computer."
        )
    };
    if network {
        return Err(remote());
    }
    // SAFETY: the texts end with 0, and the sizes are those of the buffers.
    unsafe {
        let size = root.len() as u32;
        check(GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), size)).map_err(unknown)?;
        if GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE {
            return Err(remote());
        }
        check(GetVolumeInformationW(
            root.as_ptr(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            null_mut(),
            0,
        ))
        .map_err(unknown)?;
    }
    if flags & FILE_PERSISTENT_ACLS == 0 {
        return Err(format!(
            "The drive of {name} cannot protect files from other users. Webstack needs a folder on a drive with the file system NTFS."
        ));
    }
    Ok(())
}

fn foreign_folder(dir: &Path) -> String {
    format!(
        "The folder {} belongs to a different user of this computer, so Webstack does not use it.",
        dir.display()
    )
}

/// The first file in the folder that a different user made.
fn foreign_file(dir: &Path, mine: &impl Fn(&str) -> bool) -> Result<Option<std::path::PathBuf>> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        let found = open(&path, false).and_then(|f| {
            Ok((
                f.metadata()?.file_attributes(),
                Descriptor::of(&f)?.owner()?,
            ))
        });
        let (attributes, owner) = match found {
            Ok(found) => found,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return Ok(Some(path)),
            Err(e) => return Err(e),
        };
        if !mine(&owner) {
            return Ok(Some(path));
        }
        let folder = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        if folder && attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
            let found = foreign_file(&path, mine)?;
            if found.is_some() {
                return Ok(found);
            }
        }
    }
    Ok(None)
}

/// Returns false if the folder exists. A new folder has its rights from the
/// start.
fn create(dir: &Path, sd: &Descriptor) -> Result<bool> {
    let path = wide(dir.as_os_str());
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0.0,
        bInheritHandle: 0,
    };
    // SAFETY: the path ends with 0, and the descriptor is valid.
    let make = || check(unsafe { CreateDirectoryW(path.as_ptr(), &attributes) });
    let made = match make() {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(dir.parent().ok_or(e)?)?;
            make()
        }
        other => other,
    };
    match made {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}

fn open(path: &Path, follow: bool) -> Result<File> {
    let link = if follow {
        0
    } else {
        FILE_FLAG_OPEN_REPARSE_POINT
    };
    OpenOptions::new()
        .access_mode(READ_CONTROL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | link)
        .open(path)
}

/// Replaces the access list. Files in the folder that inherit it change too.
fn set(dir: &Path, sd: &Descriptor, protected: bool) -> Result<()> {
    let path = wide(dir.as_os_str());
    let inherit = if protected {
        PROTECTED_DACL_SECURITY_INFORMATION
    } else {
        UNPROTECTED_DACL_SECURITY_INFORMATION
    };
    let (mut present, mut dacl, mut defaulted) = (0, null_mut(), 0);
    // SAFETY: the path ends with 0. `dacl` points into `sd`, which lives
    // longer than this block.
    let code = unsafe {
        check(GetSecurityDescriptorDacl(
            sd.0.0,
            &mut present,
            &mut dacl,
            &mut defaulted,
        ))?;
        SetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | inherit,
            null_mut(),
            null_mut(),
            dacl,
            null(),
        )
    };
    status(code)
}

/// Memory from a Windows call that needs `LocalFree`.
struct Local(*mut c_void);

impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: the pointer comes from a call that allocates with LocalAlloc.
        unsafe { LocalFree(self.0) };
    }
}

/// A security descriptor.
pub struct Descriptor(Local);

impl Descriptor {
    pub fn new(sddl: &str) -> Result<Self> {
        let sddl = wide(sddl.as_ref());
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: the text ends with 0.
        check(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        })?;
        Ok(Self(Local(sd)))
    }

    pub fn as_ptr(&self) -> PSECURITY_DESCRIPTOR {
        self.0.0
    }

    /// Owner and access list of an open file or folder.
    fn of(file: &File) -> Result<Self> {
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: the handle is open.
        status(unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut sd,
            )
        })?;
        Ok(Self(Local(sd)))
    }

    fn owner(&self) -> Result<String> {
        let (mut sid, mut defaulted): (PSID, _) = (null_mut(), 0);
        // SAFETY: the descriptor is valid. `sid` points into it.
        unsafe {
            check(windows_sys::Win32::Security::GetSecurityDescriptorOwner(
                self.0.0,
                &mut sid,
                &mut defaulted,
            ))?;
            sid_text(sid)
        }
    }

    /// The access list as text, to compare it with another one.
    fn rights(&self) -> Result<String> {
        let mut s: *mut u16 = null_mut();
        // SAFETY: the descriptor is valid.
        let text = unsafe {
            check(ConvertSecurityDescriptorToStringSecurityDescriptorW(
                self.0.0,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut s,
                null_mut(),
            ))?;
            take_text(s)
        };
        // The flags before the entries differ. Only "protected" is important.
        let (flags, entries) = text.split_once('(').unwrap_or((&text, ""));
        let protected = flags.trim_start_matches("D:").contains('P');
        Ok(format!("{protected}({entries}"))
    }
}

pub(crate) fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

pub(crate) fn check(ok: i32) -> Result<()> {
    if ok == 0 {
        Err(Error::last_os_error())
    } else {
        Ok(())
    }
}

fn status(code: u32) -> Result<()> {
    match code {
        0 => Ok(()),
        e => Err(Error::from_raw_os_error(e as i32)),
    }
}

/// # Safety
/// `s` is a text from Windows that ends with 0 and needs `LocalFree`.
unsafe fn take_text(s: *mut u16) -> String {
    let _free = Local(s.cast());
    // SAFETY: see above.
    unsafe {
        let n = (0..).take_while(|&i| *s.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(s, n))
    }
}

/// # Safety
/// `sid` is valid.
unsafe fn sid_text(sid: PSID) -> Result<String> {
    let mut s: *mut u16 = null_mut();
    // SAFETY: see above.
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut s))?;
        Ok(take_text(s))
    }
}

/// The user of this process, for example `S-1-5-21-1-2-3-1001`.
pub fn user_sid() -> Result<String> {
    // SAFETY: each pointer is valid for its call. The buffer is aligned for
    // TOKEN_USER, has room for the longest SID, and lives until the SID in it
    // is a text.
    unsafe {
        let mut token: HANDLE = null_mut();
        check(OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY,
            &mut token,
        ))?;
        let mut buf = [0u64; 32];
        let mut len = 0;
        let got = check(GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut len,
        ));
        CloseHandle(token);
        got?;
        sid_text((*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rights(path: &Path) -> String {
        Descriptor::of(&open(path, true).unwrap())
            .unwrap()
            .rights()
            .unwrap()
    }

    fn wanted() -> String {
        let user = user_sid().unwrap();
        let sddl = format!("D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)");
        Descriptor::new(&sddl).unwrap().rights().unwrap()
    }

    /// Only these three have access, also to what is in the folder.
    fn check_new_files(data: &Path) {
        assert_eq!(rights(data), wanted());
        let build = data.join("builds/php/8.3.1-1");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("php.exe"), "").unwrap();
        for path in [&build, &build.join("php.exe")] {
            let r = rights(path);
            assert_eq!(r.matches("(A;").count(), 3, "{r}");
            for sid in [";BA)", ";SY)"] {
                assert!(r.contains(sid), "{r}");
            }
        }
    }

    #[test]
    fn makes_the_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("a/data");
        data_folder(&data).unwrap();
        check_new_files(&data);
        data_folder(&data).unwrap();
        assert_eq!(rights(&data), wanted());
    }

    #[test]
    fn corrects_an_existing_folder() {
        let dir = tempfile::tempdir().unwrap();
        // "Authenticated Users" can change files, as in a new folder in C:\.
        let user = user_sid().unwrap();
        let open_to_all = format!("D:P(A;OICI;FA;;;{user})(A;OICI;0x1301bf;;;AU)");
        set(dir.path(), &Descriptor::new(&open_to_all).unwrap(), true).unwrap();
        let data = dir.path().join("data");
        fs::create_dir_all(data.join("old")).unwrap();
        fs::write(data.join("old/php.exe"), "").unwrap();
        assert!(rights(&data.join("old/php.exe")).contains(";AU)"));
        data_folder(&data).unwrap();
        assert!(!rights(&data.join("old/php.exe")).contains(";AU)"));
        check_new_files(&data);
    }

    #[test]
    fn finds_files_of_a_different_user() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        fs::write(dir.path().join("a/b/x"), "").unwrap();
        assert_eq!(foreign_file(dir.path(), &|_| true).unwrap(), None);
        let first = foreign_file(dir.path(), &|_| false).unwrap();
        assert_eq!(first, Some(dir.path().join("a")));
    }

    #[test]
    fn refuses_the_folder_of_a_different_user() {
        // The Windows folder belongs to "TrustedInstaller".
        let windows = std::env::var_os("SystemRoot").unwrap();
        let error = data_folder(windows.as_ref()).unwrap_err();
        assert!(error.contains("belongs to a different user"), "{error}");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("x");
        fs::write(&file, "").unwrap();
        assert!(data_folder(&file).unwrap_err().contains("not a folder"));
    }
    #[test]
    fn refuses_a_network_folder() {
        for dir in [r"\\localhost\no-share\a", r"\\?\UNC\localhost\no-share\a"] {
            let error = data_folder(Path::new(dir)).unwrap_err();
            assert!(error.contains("on the network"), "{error}");
        }
        let drive = ('D'..='Z').map(|d| format!(r"{d}:\"));
        if let Some(none) = drive.into_iter().find(|d| !Path::new(d).exists()) {
            let error = data_folder(&Path::new(&none).join("a")).unwrap_err();
            assert!(error.contains("cannot find the drive"), "{error}");
        }
    }
}
