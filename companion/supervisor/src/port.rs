//! `port.check`: is a port free, and which program has it (PRJ-35).

use std::io::ErrorKind;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::Duration;
use webstack_rpc::PortCheckResult;

pub fn check(addr: SocketAddr) -> PortCheckResult {
    // On macOS a bind to 127.0.0.1 works while another program listens on
    // all addresses, so a bind alone is not enough.
    let answers = TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok();
    if !answers {
        match TcpListener::bind(addr) {
            Ok(_) => {
                return PortCheckResult {
                    free: true,
                    ..Default::default()
                };
            }
            // Only root can use ports under 1024 on a loopback address
            // (macOS, most Linux systems).
            Err(e) if e.kind() == ErrorKind::PermissionDenied => {
                return PortCheckResult {
                    denied: true,
                    ..Default::default()
                };
            }
            // This system has no `::1`, so no program can have the port there.
            Err(e) if addr.is_ipv6() && e.kind() != ErrorKind::AddrInUse => {
                return PortCheckResult {
                    free: true,
                    ..Default::default()
                };
            }
            Err(_) => {}
        }
    }
    let pid = listener_pid(addr.port());
    let program = match pid {
        Some(pid) => program(pid),
        #[cfg(target_os = "linux")]
        None => service(addr.port()),
        #[cfg(not(target_os = "linux"))]
        None => None,
    };
    #[cfg(target_os = "linux")]
    let user = match program {
        Some(_) => None,
        None => socket(addr.port()).and_then(|s| user(s.uid)),
    };
    #[cfg(not(target_os = "linux"))]
    let user = None;
    PortCheckResult {
        pid,
        program,
        user,
        ..Default::default()
    }
}

/// Process and name of the program that listens on the port.
pub fn holder(port: u16) -> Option<(u32, String)> {
    let pid = listener_pid(port)?;
    Some((pid, program(pid)?))
}

/// The systemd service that has the port. `ss` shows the control group of a
/// socket also for the processes of other users.
#[cfg(target_os = "linux")]
fn service(port: u16) -> Option<String> {
    let out = std::process::Command::new("ss")
        .args(["-tlnH", "--cgroup"])
        .arg(format!("sport = :{port}"))
        .output()
        .ok()?;
    let sockets = String::from_utf8_lossy(&out.stdout);
    let helper = || {
        std::path::Path::new("/etc/webstack/helper.conf").exists()
            && is_from_an_earlier_helper(&sockets, port)
    };
    service_name(&sockets).or_else(|| helper().then(|| OTHER_WEBSTACK.into()))
}

/// Reads `… cgroup:/system.slice/apache2.service`. The service of a user session
/// is not the name of a program.
#[cfg(target_os = "linux")]
fn service_name(sockets: &str) -> Option<String> {
    let (_, group) = sockets.lines().find_map(|l| l.split_once("cgroup:/"))?;
    let group = group.split_whitespace().next()?;
    let mut names = group
        .split('/')
        .filter_map(|part| part.strip_suffix(".service"));
    names.rfind(|n| !n.starts_with("user@")).map(|n| match n {
        // The helper opens the ports for the app. For the app of this user, the
        // process is known.
        "webstack-helper" => OTHER_WEBSTACK.into(),
        _ => n.to_string(),
    })
}

#[cfg(target_os = "linux")]
const OTHER_WEBSTACK: &str = "Webstack of a different user";

/// The helper opened the socket and gave it away, and then its service started
/// again. The control group of the socket is then gone.
#[cfg(target_os = "linux")]
fn is_from_an_earlier_helper(sockets: &str, port: u16) -> bool {
    matches!(port, 80 | 443) && sockets.contains(" cgroup:unreachable:")
}

/// The name of a user. Root has too many programs to help.
#[cfg(target_os = "linux")]
fn user(uid: u32) -> Option<String> {
    if uid == 0 {
        return None;
    }
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found = std::ptr::null_mut();
    let mut text = [0; 4096];
    // SAFETY: all pointers are valid for the call, and the size is correct.
    // The name is in `text`.
    unsafe {
        libc::getpwuid_r(uid, &mut entry, text.as_mut_ptr(), text.len(), &mut found);
        (!found.is_null()).then(|| {
            std::ffi::CStr::from_ptr(entry.pw_name)
                .to_string_lossy()
                .into_owned()
        })
    }
}

fn program(pid: u32) -> Option<String> {
    let exe = crate::platform::proc_info(pid).map(|i| i.exe);
    #[cfg(windows)]
    if exe.is_none() {
        // The core of Windows opens the ports of IIS and of other services
        // that use its web server.
        return match pid {
            4 => Some("System, for example IIS".into()),
            _ => crate::platform::process_name(pid),
        };
    }
    Some(exe?.file_name()?.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
struct Socket {
    inode: String,
    uid: u32,
}

/// Finds the socket that listens in `/proc/net`.
#[cfg(target_os = "linux")]
fn socket(port: u16) -> Option<Socket> {
    let suffix = format!(":{port:04X}");
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().find_map(|f| {
        let table = std::fs::read_to_string(f).ok()?;
        table.lines().skip(1).find_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            // Local address, state 0A = LISTEN, user, inode.
            if !f.get(1)?.ends_with(&suffix) || *f.get(3)? != "0A" {
                return None;
            }
            Some(Socket {
                uid: f.get(7)?.parse().ok()?,
                inode: f.get(9)?.to_string(),
            })
        })
    })
}

/// The process that has the socket open. Other users' processes are not
/// visible.
#[cfg(target_os = "linux")]
fn listener_pid(port: u16) -> Option<u32> {
    let link = format!("socket:[{}]", socket(port)?.inode);
    std::fs::read_dir("/proc").ok()?.flatten().find_map(|p| {
        let pid: u32 = p.file_name().to_str()?.parse().ok()?;
        std::fs::read_dir(p.path().join("fd"))
            .ok()?
            .flatten()
            .any(|fd| std::fs::read_link(fd.path()).is_ok_and(|t| t.as_os_str() == link.as_str()))
            .then_some(pid)
    })
}

#[cfg(target_os = "macos")]
fn listener_pid(port: u16) -> Option<u32> {
    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-nP", "-Fp", "-sTCP:LISTEN"])
        .arg(format!("-iTCP:{port}"))
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('p')?.parse().ok())
}

#[cfg(windows)]
fn listener_pid(port: u16) -> Option<u32> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    /// Rows of a table: a u32 count, then the rows. Both row types align to 4.
    fn rows<T: Copy>(family: u16) -> Vec<T> {
        // SAFETY: the buffer has at least the size that is passed, and the
        // row count comes from the system.
        unsafe {
            let mut size = 0u32;
            let class = TCP_TABLE_OWNER_PID_LISTENER;
            GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, family.into(), class, 0);
            let mut buf = vec![0u32; size as usize / 4 + 1024];
            size = (buf.len() * 4) as u32;
            let table = buf.as_mut_ptr().cast();
            if GetExtendedTcpTable(table, &mut size, 0, family.into(), class, 0) != 0 {
                return Vec::new();
            }
            let first = buf.as_ptr().add(1).cast::<T>();
            (0..buf[0] as usize).map(|i| first.add(i).read()).collect()
        }
    }
    // The port is in network byte order in the low 16 bits.
    let same = |p: u32| u16::from_be(p as u16) == port;
    rows::<MIB_TCPROW_OWNER_PID>(AF_INET)
        .iter()
        .find(|r| same(r.dwLocalPort))
        .map(|r| r.dwOwningPid)
        .or_else(|| {
            rows::<MIB_TCP6ROW_OWNER_PID>(AF_INET6)
                .iter()
                .find(|r| same(r.dwLocalPort))
                .map(|r| r.dwOwningPid)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_the_service_of_a_socket() {
        let line = |group: &str| format!("LISTEN 0 511 *:80 *:* cgroup:{group} \n");
        let name = |group: &str| service_name(&line(group));
        assert_eq!(name("/system.slice/apache2.service").unwrap(), "apache2");
        assert_eq!(
            name("/system.slice/system-postgresql.slice/postgresql@17-main.service").unwrap(),
            "postgresql@17-main"
        );
        assert_eq!(
            name("/user.slice/user-1.slice/user@1.service/app.slice/x.scope"),
            None
        );
        assert_eq!(
            name("/system.slice/webstack-helper.service").unwrap(),
            "Webstack of a different user"
        );
        assert_eq!(name("/"), None);
        let gone = "LISTEN 0 4096 127.0.0.1:443 0.0.0.0:* cgroup:unreachable:1c0f \n";
        assert_eq!(service_name(gone), None);
        assert!(is_from_an_earlier_helper(gone, 443));
        assert!(!is_from_an_earlier_helper(gone, 3306));
        assert!(!is_from_an_earlier_helper(&line("/a.slice/b.scope"), 443));
        assert_eq!(service_name(""), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn finds_the_user_of_a_socket() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        // SAFETY: plain syscall.
        let uid = unsafe { libc::getuid() };
        assert_eq!(socket(l.local_addr().unwrap().port()).unwrap().uid, uid);
        assert_eq!(user(0), None);
        assert_eq!(user(u32::MAX - 1), None);
    }

    #[test]
    fn finds_the_program() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let r = check(addr);
        assert!(!r.free);
        assert_eq!(r.pid, Some(std::process::id()));
        let me = std::env::current_exe().unwrap();
        assert_eq!(r.program.as_deref(), me.file_name().unwrap().to_str());
        drop(l);
        assert!(check(addr).free);
    }

    #[cfg(windows)]
    #[test]
    fn names_a_process_that_it_cannot_open() {
        let me = std::env::current_exe().unwrap();
        assert_eq!(
            crate::platform::process_name(std::process::id()).as_deref(),
            me.file_name().unwrap().to_str()
        );
        assert_eq!(program(4).as_deref(), Some("System, for example IIS"));
    }
}
