//! The end of the Windows session: sign-out, restart or shutdown.
//!
//! Windows sends `WM_ENDSESSION` to the windows of one process after the
//! other, and waits at most 5 s for each. The supervisor has a hidden window
//! for this message, and asks to be the first process. The servers get their
//! turn later, so they have time to stop.

use crate::Msg;
use std::sync::OnceLock;
use std::sync::mpsc::{self, Sender};
use std::time::Duration;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Threading::SetProcessShutdownParameters;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, RegisterClassW,
    WM_ENDSESSION, WNDCLASSW,
};

/// The name of the window class.
pub const WINDOW: &str = "WebstackCompanion";
/// Windows ends a process that needs 5 s.
const LIMIT: Duration = Duration::from_millis(4500);
/// Do not ask the user if this process needs more time.
const SHUTDOWN_NORETRY: u32 = 1;
/// The first level that a program can have. Other programs have 0x280.
const FIRST: u32 = 0x3FF;

static MAIN_LOOP: OnceLock<Sender<Msg>> = OnceLock::new();

/// Watches for the end of the session on its own thread.
pub(crate) fn watch(tx: Sender<Msg>) {
    if MAIN_LOOP.set(tx).is_ok() {
        std::thread::spawn(|| {
            if let Err(e) = message_loop() {
                log_line!("supervisor: cannot watch for the end of the session: {e}");
            }
        });
    }
}

fn message_loop() -> std::io::Result<()> {
    let class: Vec<u16> = WINDOW.encode_utf16().chain(Some(0)).collect();
    // SAFETY: the names end with NUL and live until the end of the loop; the
    // results are checked.
    unsafe {
        if SetProcessShutdownParameters(FIRST, SHUTDOWN_NORETRY) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut info: WNDCLASSW = std::mem::zeroed();
        info.lpfnWndProc = Some(on_message);
        info.lpszClassName = class.as_ptr();
        let none = std::ptr::null_mut();
        if RegisterClassW(&info) == 0
            || CreateWindowExW(
                0,
                class.as_ptr(),
                class.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                none,
                none,
                none,
                std::ptr::null(),
            )
            .is_null()
        {
            return Err(std::io::Error::last_os_error());
        }
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, none, 0, 0) > 0 {
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}

unsafe extern "system" fn on_message(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // `wparam` is 0 if a program or the user stopped the end of the session.
    if message == WM_ENDSESSION && wparam != 0 {
        let (done, wait) = mpsc::channel();
        if let Some(tx) = MAIN_LOOP.get()
            && tx.send(Msg::SessionEnd(done)).is_ok()
        {
            // Windows can end this process when this function returns.
            let _ = wait.recv_timeout(LIMIT);
        }
        return 0;
    }
    // SAFETY: the arguments come from Windows.
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}
