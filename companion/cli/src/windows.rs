//! The named pipe `\\.\pipe\webstack-<SID>-<data folder>`.

use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{Error, Result};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::ptr::null_mut;
use std::time::Duration;
use webstack_supervisor::access::{Descriptor, user_sid};
use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES,
};

pub type Stream = File;

/// One user can have more than one data folder, for example for tests.
fn name(data: &Path) -> Result<String> {
    let data = data.canonicalize().unwrap_or_else(|_| data.into());
    let data = data.to_string_lossy().to_lowercase();
    // FNV-1a. An old command must find a new app, so the method cannot change.
    let hash = data.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, b| {
        (hash ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    Ok(format!(r"\\.\pipe\webstack-{}-{hash:016x}", user_sid()?))
}

pub struct Listener {
    name: Vec<u16>,
    /// The access rights as text.
    access: String,
    /// It waits for a client. There is always one, so the name stays ours.
    next: File,
}

impl Listener {
    pub fn new(data: &Path) -> Result<Listener> {
        let name = name(data)?;
        let name: Vec<u16> = OsStr::new(&name).encode_wide().chain([0]).collect();
        // Only this user has access, and nobody through the network.
        let access = format!("D:P(A;;GA;;;{})", user_sid()?);
        let next = instance(&name, &access, FILE_FLAG_FIRST_PIPE_INSTANCE)?;
        Ok(Listener { name, access, next })
    }

    pub fn accept(&mut self) -> Result<Stream> {
        // SAFETY: the handle is open.
        if unsafe { ConnectNamedPipe(self.next.as_raw_handle(), null_mut()) } == 0 {
            let e = Error::last_os_error();
            if e.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) {
                // The client is gone. This instance cannot wait again.
                self.next = instance(&self.name, &self.access, 0)?;
                return Err(e);
            }
        }
        let next = instance(&self.name, &self.access, 0)?;
        Ok(std::mem::replace(&mut self.next, next))
    }
}

fn instance(name: &[u16], access: &str, flags: u32) -> Result<File> {
    let access = Descriptor::new(access)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: access.as_ptr(),
        bInheritHandle: 0,
    };
    // SAFETY: a name that ends with 0, and attributes that live until the call
    // returns. The file owns the new handle.
    unsafe {
        let handle = CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | flags,
            PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            4096,
            4096,
            0,
            &attributes,
        );
        if handle == INVALID_HANDLE_VALUE {
            return Err(Error::last_os_error());
        }
        Ok(File::from_raw_handle(handle))
    }
}

pub fn connect(data: &Path) -> Result<Stream> {
    let name = name(data)?;
    for _ in 0..40 {
        let mut options = OpenOptions::new();
        options.read(true).write(true);
        // The other side cannot act as this user.
        let result = options
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(&name);
        match result {
            // All instances have a client for a moment.
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                std::thread::sleep(Duration::from_millis(50));
            }
            result => return result,
        }
    }
    Err(Error::from_raw_os_error(ERROR_PIPE_BUSY as i32))
}

/// Waits until the other side has the answer. Without this, the answer can be lost.
pub fn finish(stream: Stream) {
    let _ = stream.sync_all();
}
