use crate::{Error, Result};
use std::ffi::{OsStr, c_void};
use std::fs::{File, OpenOptions};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use webstack_supervisor::elevate;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::Security::Cryptography::{
    CERT_NAME_ATTR_TYPE, CertGetNameStringW, szOID_ORGANIZATION_NAME,
};
use windows_sys::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CHOICE_FILE,
    WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_SHARE_READ, GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
};

/// Exit codes of Windows installers.
mod exit {
    pub const OK: u32 = 0;
    pub const USER_CANCELLED: u32 = 1602;
    /// A newer version is there.
    pub const OTHER_VERSION: u32 = 1638;
    pub const RESTART_STARTED: u32 = 1641;
    pub const RESTART_NEEDED: u32 = 3010;
}

/// `None` if the file is missing.
pub fn file_version(file: &str) -> Result<Option<[u16; 4]>> {
    let path = expand(file)?;
    if !path.is_file() {
        return Ok(None);
    }
    let failed = || Error::Io(std::io::Error::last_os_error());
    let name = wide(path.as_os_str());
    // SAFETY: the buffer has the size that the system asks for, and is
    // aligned. `info` points into it.
    unsafe {
        let size = GetFileVersionInfoSizeW(name.as_ptr(), null_mut());
        if size == 0 {
            return Err(failed());
        }
        let mut data = vec![0u64; (size as usize).div_ceil(8)];
        if GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
            return Err(failed());
        }
        let mut info: *mut c_void = null_mut();
        let mut len = 0;
        let root = wide("\\".as_ref());
        let found = VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), &mut info, &mut len);
        if found == 0 || (len as usize) < size_of::<VS_FIXEDFILEINFO>() {
            return Err(failed());
        }
        let info = &*info.cast::<VS_FIXEDFILEINFO>();
        let (ms, ls) = (info.dwFileVersionMS, info.dwFileVersionLS);
        Ok(Some([
            (ms >> 16) as u16,
            ms as u16,
            (ls >> 16) as u16,
            ls as u16,
        ]))
    }
}

/// Checks that `signer` signed the file, then runs it with admin rights.
pub fn run(file: &Path, signer: &str, args: &[String], started: &mut dyn FnMut()) -> Result<()> {
    // While this handle is open, no process can change, move or delete the
    // file, so the file that runs is the file that was checked.
    let locked = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(file)?;
    let organization = organization(file, &locked)?;
    if organization != signer {
        let m = format!("the signer is \"{organization}\", not \"{signer}\"");
        return Err(Error::BadInstaller(m));
    }
    started();
    let result = elevate::run(file, &args.join(" "), true);
    drop(locked);
    match result {
        Ok(exit::OK | exit::OTHER_VERSION | exit::RESTART_NEEDED | exit::RESTART_STARTED) => Ok(()),
        Ok(exit::USER_CANCELLED) => Err(Error::Cancelled),
        Ok(code) => Err(Error::Installer(format!("exit code {code}"))),
        Err(e) if elevate::declined(&e) => Err(Error::Cancelled),
        Err(e) => Err(Error::Installer(e.to_string())),
    }
}

/// Checks the Authenticode signature. Returns the organization in the
/// certificate of the signer.
fn organization(path: &Path, file: &File) -> Result<String> {
    let name = wide(path.as_os_str());
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: the structures are valid when they are all zero, and they live
    // until the state is closed. The provider data belongs to the state.
    unsafe {
        let mut info: WINTRUST_FILE_INFO = std::mem::zeroed();
        info.cbStruct = size_of::<WINTRUST_FILE_INFO>() as u32;
        info.pcwszFilePath = name.as_ptr();
        info.hFile = file.as_raw_handle();
        let mut data: WINTRUST_DATA = std::mem::zeroed();
        data.cbStruct = size_of::<WINTRUST_DATA>() as u32;
        data.dwUIChoice = WTD_UI_NONE;
        // A company network can block the revocation servers.
        data.fdwRevocationChecks = WTD_REVOKE_NONE;
        data.dwUnionChoice = WTD_CHOICE_FILE;
        data.Anonymous.pFile = &mut info;
        data.dwStateAction = WTD_STATEACTION_VERIFY;
        let no_window: HWND = -1isize as HWND;
        let status = WinVerifyTrust(no_window, &mut action, (&raw mut data).cast());
        let result = if status == 0 {
            signer(data.hWVTStateData).ok_or_else(|| "the signature has no organization".into())
        } else {
            let e = std::io::Error::from_raw_os_error(status);
            Err(format!("the signature is not valid: {e}"))
        };
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(no_window, &mut action, (&raw mut data).cast());
        result.map_err(Error::BadInstaller)
    }
}

/// SAFETY: `state` comes from a successful `WinVerifyTrust` and is open.
unsafe fn signer(state: windows_sys::Win32::Foundation::HANDLE) -> Option<String> {
    unsafe {
        let provider = WTHelperProvDataFromStateData(state);
        if provider.is_null() {
            return None;
        }
        let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
        if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
            return None;
        }
        let cert = (*(*signer).pasCertChain).pCert;
        let mut buf = [0u16; 256];
        let kind = CERT_NAME_ATTR_TYPE;
        let oid = szOID_ORGANIZATION_NAME.cast();
        let len = CertGetNameStringW(cert, kind, 0, oid, buf.as_mut_ptr(), buf.len() as u32);
        // The length includes the NUL.
        (len > 1).then(|| String::from_utf16_lossy(&buf[..len as usize - 1]))
    }
}

/// `%SystemRoot%` at the start is the Windows folder.
fn expand(file: &str) -> Result<PathBuf> {
    match file.strip_prefix("%SystemRoot%\\") {
        Some(rest) => {
            let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
            Ok(PathBuf::from(root).join(rest))
        }
        None if file.contains('%') => Err(Error::BadCatalog(format!("path {file}"))),
        None => Ok(file.into()),
    }
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        let system = file_version("%SystemRoot%\\System32\\kernel32.dll");
        assert!(system.unwrap().unwrap()[0] >= 6);
        let missing = file_version("%SystemRoot%\\System32\\missing.dll");
        assert_eq!(missing.unwrap(), None);
        assert!(file_version("%TEMP%\\a.dll").is_err());
    }

    /// Needs a file of the runtime itself, because it has its signature inside.
    #[test]
    fn signatures() {
        let source = expand("%SystemRoot%\\System32\\vcruntime140.dll").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.dll");
        let check = |data: &[u8]| {
            std::fs::write(&file, data).unwrap();
            organization(&file, &File::open(&file).unwrap())
        };
        let mut data = std::fs::read(source).unwrap();
        assert_eq!(check(&data).unwrap(), "Microsoft Corporation");
        let middle = data.len() / 2;
        data[middle] ^= 1;
        assert!(matches!(check(&data), Err(Error::BadInstaller(_))));
    }
}
