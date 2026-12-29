//! Puts a dialog of this process in front of the windows of other programs.

use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::Duration;
use windows_sys::Win32::Foundation::{HWND, LPARAM};
use windows_sys::Win32::System::Threading::GetCurrentProcessId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId,
    HWND_TOPMOST, IsWindowVisible, SW_MINIMIZE, SW_RESTORE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SetForegroundWindow, SetWindowPos, ShowWindow, WS_EX_TOPMOST,
};

const INTERVAL: Duration = Duration::from_millis(50);

/// How often to try with one window.
const TRIES: u8 = 3;

/// The windows that [`raise`] moved, with the number of tries.
type Tries = Vec<(HWND, u8)>;

/// Runs `work`. Until it ends, each window that this process opens goes to the
/// front and stays there. The companion has no other windows.
pub fn in_front<T>(work: impl FnOnce() -> T) -> T {
    std::thread::scope(|s| {
        // The channel closes when `work` ends, also after a panic.
        let (_end, ended) = channel::<()>();
        s.spawn(move || {
            let mut tries = Tries::new();
            while ended.recv_timeout(INTERVAL) == Err(RecvTimeoutError::Timeout) {
                // SAFETY: `raise` has the type that the call needs, and it
                // gets a pointer to `tries`, which no other code uses now.
                unsafe { EnumWindows(Some(raise), &raw mut tries as LPARAM) };
            }
        });
        work()
    })
}

unsafe extern "system" fn raise(window: HWND, tries: LPARAM) -> i32 {
    // SAFETY: `tries` comes from `in_front`. A window that closed in the
    // meantime only makes a call fail.
    unsafe {
        let mut process = 0;
        GetWindowThreadProcessId(window, &mut process);
        if process != GetCurrentProcessId() || !visible(window) {
            return 1;
        }
        // The window can be in front of the others, but not get the keys: after
        // a dialog for admin rights, Windows activates the last window again.
        if topmost(window) && GetForegroundWindow() == window {
            return 1;
        }
        let tries = &mut *(tries as *mut Tries);
        let n = match tries.iter().position(|(w, _)| *w == window) {
            Some(n) => n,
            None => {
                tries.push((window, 0));
                tries.len() - 1
            }
        };
        if tries[n].1 == TRIES {
            return 1;
        }
        tries[n].1 += 1;
        let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, keep);
        // This process is not the one that the user works with. So Windows
        // refuses this call, and `HWND_TOPMOST` has no effect until the window
        // is active. Windows does activate a window that is restored.
        if SetForegroundWindow(window) == 0 || GetForegroundWindow() != window {
            ShowWindow(window, SW_MINIMIZE);
            ShowWindow(window, SW_RESTORE);
        }
    }
    1
}

/// A service has no screen, so no window is visible in a test on a CI runner.
fn visible(window: HWND) -> bool {
    // SAFETY: as in `raise`.
    cfg!(test) || unsafe { IsWindowVisible(window) != 0 }
}

fn topmost(window: HWND) -> bool {
    // SAFETY: as in `raise`.
    unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST != 0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr::null_mut;
    use std::time::Instant;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, MB_OK, MessageBoxW, PostMessageW, WM_CLOSE,
    };

    #[test]
    fn a_dialog_goes_to_the_front() {
        let title: Vec<u16> = "Webstack test dialog\0".encode_utf16().collect();
        let name = title.clone();
        let watcher = std::thread::spawn(move || {
            let end = Instant::now() + Duration::from_secs(20);
            let (mut window, mut front) = (null_mut(), false);
            while !front && Instant::now() < end {
                std::thread::sleep(Duration::from_millis(20));
                // SAFETY: the title ends with 0.
                window = unsafe { FindWindowW(null_mut(), name.as_ptr()) };
                front = !window.is_null() && topmost(window);
            }
            // SAFETY: closes the dialog, also if the test failed.
            unsafe { PostMessageW(window, WM_CLOSE, 0, 0) };
            front
        });
        // SAFETY: the texts end with 0.
        in_front(|| unsafe { MessageBoxW(null_mut(), title.as_ptr(), title.as_ptr(), MB_OK) });
        assert!(watcher.join().unwrap());
    }
}
