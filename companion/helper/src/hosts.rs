//! The block of the app in the system hosts file (functional spec 8.2).
//!
//! Only the lines from `# BEGIN Webstack` to `# END Webstack` belong to the
//! app. All other bytes stay as they are (DOM-10).

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use webstack_rpc::{HostsEntry, HostsState};

const BEGIN: &str = "# BEGIN Webstack";
const END: &str = "# END Webstack";
const MAX_ENTRIES: usize = 1000;

/// The system hosts file.
pub fn path() -> PathBuf {
    #[cfg(windows)]
    return crate::windows::system_folder().join(r"drivers\etc\hosts");
    #[cfg(not(windows))]
    PathBuf::from("/etc/hosts")
}

/// The name rule of DOM-3, as in `app/src/shared/hostname.ts`.
fn valid_host(host: &str) -> bool {
    let label = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    host.len() <= 253
        && host != "localhost"
        && host.split('.').all(label)
        && !host
            .rsplit('.')
            .next()
            .is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit()))
}

pub fn check(entries: &[HostsEntry]) -> Result<(), String> {
    if entries.len() > MAX_ENTRIES {
        return Err(format!("more than {MAX_ENTRIES} hostnames"));
    }
    for e in entries {
        if !valid_host(&e.host) {
            return Err(format!("not a valid hostname: {:?}", e.host));
        }
        if !e.v4 && !e.v6 {
            return Err(format!("{} has no address", e.host));
        }
    }
    Ok(())
}

pub fn read(path: &Path) -> io::Result<HostsState> {
    Ok(File::parse(&load(path)?).state)
}

/// Replaces the block. Returns false if the file has these entries already.
pub fn apply(path: &Path, entries: &[HostsEntry]) -> io::Result<bool> {
    check(entries).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    let old = load(path)?;
    let new = File::parse(&old).with(entries);
    if new == old {
        return Ok(false);
    }
    save(path, &new)?;
    #[cfg(windows)]
    touch(path)?;
    #[cfg(unix)]
    flush_names();
    Ok(true)
}

fn load(path: &Path) -> io::Result<Vec<u8>> {
    let bytes = match std::fs::read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
        other => other?,
    };
    // UTF-16. The system does not read such a file, and a change here would
    // damage it.
    if bytes.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the hosts file is not a text file",
        ));
    }
    Ok(bytes)
}

/// A hosts file, split into the lines of the app and the others.
struct File<'a> {
    /// Lines of others, with their line ends.
    before: Vec<&'a [u8]>,
    after: Vec<&'a [u8]>,
    state: HostsState,
    eol: &'static str,
}

impl<'a> File<'a> {
    fn parse(bytes: &'a [u8]) -> Self {
        let lines: Vec<&[u8]> = bytes.split_inclusive(|b| *b == b'\n').collect();
        let text = |i: usize| std::str::from_utf8(lines[i]).map_or("", str::trim);
        let mut f = File {
            before: Vec::new(),
            after: Vec::new(),
            state: HostsState {
                entries: Vec::new(),
                block_ok: true,
            },
            eol: match lines.first() {
                Some(l) if l.ends_with(b"\r\n") => "\r\n",
                None if cfg!(windows) => "\r\n",
                _ => "\n",
            },
        };
        let mut blocks = 0;
        let mut i = 0;
        while i < lines.len() {
            match text(i) {
                BEGIN => {
                    blocks += 1;
                    let next = (i + 1..lines.len()).find(|j| matches!(text(*j), BEGIN | END));
                    let complete = next.filter(|j| text(*j) == END);
                    i += 1;
                    // Without the end marker, only lines that look like ours
                    // belong to the block.
                    while complete.map_or(i < lines.len(), |end| i < end) {
                        match own_line(text(i)) {
                            Some((v4, host)) => f.add(v4, host),
                            None if complete.is_some() => f.state.block_ok = false,
                            None => break,
                        }
                        i += 1;
                    }
                    match complete {
                        Some(end) => i = end + 1,
                        None => f.state.block_ok = false,
                    }
                }
                END => {
                    f.state.block_ok = false;
                    i += 1;
                }
                _ => {
                    let part = if blocks == 0 {
                        &mut f.before
                    } else {
                        &mut f.after
                    };
                    part.push(lines[i]);
                    i += 1;
                }
            }
        }
        f.state.block_ok &= blocks < 2;
        f
    }

    fn add(&mut self, v4: bool, host: &str) {
        let entries = &mut self.state.entries;
        let i = entries
            .iter()
            .position(|e| e.host == host)
            .unwrap_or_else(|| {
                entries.push(HostsEntry {
                    host: host.into(),
                    v4: false,
                    v6: false,
                });
                entries.len() - 1
            });
        if v4 {
            entries[i].v4 = true;
        } else {
            entries[i].v6 = true;
        }
    }

    /// The file with these entries in the block.
    fn with(&self, entries: &[HostsEntry]) -> Vec<u8> {
        let mut out = self.before.concat();
        if !entries.is_empty() {
            if !out.is_empty() && !out.ends_with(b"\n") {
                out.extend(self.eol.bytes());
            }
            let mut line = |s: &str| {
                out.extend(s.bytes());
                out.extend(self.eol.bytes());
            };
            line(BEGIN);
            for e in entries {
                if e.v4 {
                    line(&format!("127.0.0.1 {}", e.host));
                }
                if e.v6 {
                    line(&format!("::1 {}", e.host));
                }
            }
            line(END);
        }
        out.extend(self.after.concat());
        out
    }
}

/// `(true, host)` for a `127.0.0.1` line, `(false, host)` for a `::1` line.
fn own_line(line: &str) -> Option<(bool, &str)> {
    let (addr, host) = line.split_once(' ')?;
    let v4 = match addr {
        "127.0.0.1" => true,
        "::1" => false,
        _ => return None,
    };
    valid_host(host).then_some((v4, host))
}

/// The user can change the file, but not its folder, so the file
/// gets the new text in place.
#[cfg(windows)]
fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = open(path, true)?;
    file.write_all(bytes)?;
    file.sync_all()
}

#[cfg(windows)]
fn open(path: &Path, truncate: bool) -> io::Result<std::fs::File> {
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
    // Other programs, such as virus scanners, open the file for a moment.
    let mut tries = 20;
    loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .truncate(truncate)
            .open(path)
        {
            Err(e)
                if tries > 0
                    && matches!(
                        e.raw_os_error().map(|c| c as u32),
                        Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
                    ) =>
            {
                tries -= 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            other => return other,
        }
    }
}

/// Writes a new file and renames it, so the hosts file is always complete.
#[cfg(unix)]
fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let path = &std::fs::canonicalize(path).unwrap_or_else(|_| path.into());
    let tmp = path.with_file_name(".hosts.webstack");
    let _ = std::fs::remove_file(&tmp);
    // create_new: never write through a link.
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let write = |file: &mut std::fs::File| {
        file.write_all(bytes)?;
        let mode = std::fs::metadata(path).map_or(0o644, |m| m.mode() & 0o777);
        file.set_permissions(std::fs::Permissions::from_mode(mode))?;
        #[cfg(target_os = "linux")]
        copy_selinux_label(path, &tmp);
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    };
    let result = write(&mut file);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    match result {
        // The file is a mount point, as in a container.
        Err(e) if e.raw_os_error() == Some(libc::EBUSY) => std::fs::write(path, bytes),
        other => other,
    }
}

/// A new file in `/etc` gets another SELinux type than the hosts file.
#[cfg(target_os = "linux")]
fn copy_selinux_label(from: &Path, to: &Path) {
    use std::os::unix::ffi::OsStrExt;
    let name = c"security.selinux".as_ptr();
    let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes());
    let (Ok(from), Ok(to)) = (c(from), c(to)) else {
        return;
    };
    let mut label = [0u8; 256];
    // SAFETY: the strings end with NUL, and the buffer has the size that is
    // passed. Without SELinux the first call fails.
    unsafe {
        let n = libc::getxattr(from.as_ptr(), name, label.as_mut_ptr().cast(), label.len());
        if n > 0 {
            libc::setxattr(to.as_ptr(), name, label.as_ptr().cast(), n as usize, 0);
        }
    }
}

/// Makes a change visible at once (DOM-15). Windows reads the hosts file again
/// when it changes. But a lookup during the write can put "unknown" in the name
/// cache, where it stays for minutes. Only a later change of the file removes
/// it: `ipconfig /flushdns` needs admin rights.
#[cfg(windows)]
fn touch(path: &Path) -> io::Result<()> {
    open(path, false)?.set_modified(std::time::SystemTime::now())
}

/// Looks up the hostnames in the block, and touches the file until Windows
/// finds them. Returns a hostname that is still unknown.
#[cfg(windows)]
pub fn settle(path: &Path, entries: &[HostsEntry]) -> Option<String> {
    use std::net::ToSocketAddrs;
    let hosts = entries.iter().map(|e| e.host.clone()).collect();
    let find = |host: &str| {
        let addrs = (host, 80).to_socket_addrs();
        addrs.is_ok_and(|mut list| list.any(|a| a.ip().is_loopback()))
    };
    // The lookup shows if this did not work.
    let again = || drop(touch(path));
    unknown(hosts, std::time::Duration::from_secs(3), find, again)
}

/// Calls `again` until `find` finds all hosts, or until the time ends.
#[cfg(any(windows, test))]
fn unknown(
    mut hosts: Vec<String>,
    limit: std::time::Duration,
    find: fn(&str) -> bool,
    mut again: impl FnMut(),
) -> Option<String> {
    use std::time::{Duration, Instant};
    // One change of the file is good for all names, so some are sufficient.
    hosts.truncate(20);
    let end = Instant::now() + limit;
    let mut host = hosts.first()?.clone();
    loop {
        // A lookup in the network can take long, so it has its own thread.
        let (found, result) = std::sync::mpsc::channel();
        let list = hosts.clone();
        std::thread::spawn(move || found.send(list.into_iter().find(|h| !find(h))));
        match result.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok(None) => return None,
            Ok(Some(h)) => host = h,
            Err(_) => return Some(host),
        }
        again();
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Makes a change visible at once (DOM-15).
#[cfg(unix)]
fn flush_names() {
    #[cfg(target_os = "macos")]
    let commands: &[&[&str]] = &[
        &["/usr/bin/dscacheutil", "-flushcache"],
        &["/usr/bin/killall", "-HUP", "mDNSResponder"],
    ];
    #[cfg(target_os = "linux")]
    let commands: &[&[&str]] = &[&["/usr/bin/resolvectl", "flush-caches"]];

    for argv in commands {
        let mut cmd = std::process::Command::new(argv[0]);
        cmd.args(&argv[1..])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // The program is missing where there is no such cache.
        let _ = cmd.status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn both(host: &str) -> HostsEntry {
        HostsEntry {
            host: host.into(),
            v4: true,
            v6: true,
        }
    }

    fn with(old: &str, entries: &[HostsEntry]) -> String {
        String::from_utf8(File::parse(old.as_bytes()).with(entries)).unwrap()
    }

    const BLOCK: &str = "# BEGIN Webstack\n127.0.0.1 a.test\n::1 a.test\n# END Webstack\n";

    #[test]
    fn adds_replaces_and_removes_the_block() {
        let old = "127.0.0.1\tlocalhost\n# note\n";
        let new = with(old, &[both("a.test")]);
        assert_eq!(new, format!("{old}{BLOCK}"));
        assert_eq!(with(&new, &[both("a.test")]), new);
        assert_eq!(with(&new, &[]), old);
        // Lines after the block stay after it.
        let more = format!("{new}10.0.0.1 nas\n");
        let changed = with(&more, &[both("b.test")]);
        assert_eq!(changed, more.replace("a.test", "b.test"));
        assert_eq!(with(&more, &[]), format!("{old}10.0.0.1 nas\n"));
    }

    #[test]
    fn keeps_line_ends_and_other_bytes() {
        let old = b"# caf\xe9\r\n127.0.0.1 localhost";
        let new = File::parse(old).with(&[both("a.test")]);
        assert!(new.starts_with(b"# caf\xe9\r\n127.0.0.1 localhost\r\n# BEGIN Webstack\r\n"));
        assert!(new.ends_with(b"::1 a.test\r\n# END Webstack\r\n"));
        assert!(File::parse(&new).state.block_ok);
    }

    #[test]
    fn reads_the_block() {
        let f = File::parse(BLOCK.as_bytes());
        assert!(f.state.block_ok);
        assert_eq!(f.state.entries, [both("a.test")]);
        assert!(File::parse(b"127.0.0.1 localhost\n").state.block_ok);
    }

    #[test]
    fn repairs_a_damaged_block() {
        for (old, rest) in [
            // No end marker: the lines of others stay.
            (
                "x\n# BEGIN Webstack\n::1 a.test\n1.2.3.4 nas\n",
                "x\n1.2.3.4 nas\n",
            ),
            ("x\n# END Webstack\ny\n", "x\ny\n"),
            // Two blocks.
            (&format!("{BLOCK}x\n{BLOCK}y\n"), "x\ny\n"),
            // A foreign line in the block.
            (
                "# BEGIN Webstack\n1.2.3.4 a.test\n# END Webstack\nx\n",
                "x\n",
            ),
        ] {
            assert!(!File::parse(old.as_bytes()).state.block_ok, "{old}");
            assert_eq!(with(old, &[]), rest);
            let new = with(old, &[both("b.test")]);
            let state = File::parse(new.as_bytes()).state;
            assert_eq!(
                (state.block_ok, state.entries),
                (true, vec![both("b.test")])
            );
        }
    }

    #[test]
    fn checks_names() {
        let long = format!("{}.test", "a".repeat(64));
        let too_long = vec!["a".repeat(60); 5].join(".");
        for bad in [
            "",
            ".",
            "a..test",
            "a.test.",
            "A.test",
            "a b",
            "a.test\n1.2.3.4 x",
            "a#b",
            "-a.test",
            "a-.test",
            "*.test",
            "a_b.test",
            "é.test",
            "localhost",
            "127.0.0.1",
            "a.1",
            &long,
            &too_long,
        ] {
            assert!(check(&[both(bad)]).is_err(), "{bad:?}");
        }
        for good in ["a.test", "xn--bcher-kva.test", "a.b-c.d1", "1a.localhost"] {
            assert_eq!(check(&[both(good)]), Ok(()));
        }
        let no_address = HostsEntry {
            v4: false,
            v6: false,
            ..both("a.test")
        };
        assert!(check(&[no_address]).is_err());
        assert!(check(&vec![both("a.test"); 1001]).is_err());
    }

    #[test]
    fn waits_until_the_names_are_known() {
        use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
        use std::time::Duration;
        static CHANGES: AtomicU8 = AtomicU8::new(0);
        let find = |host: &str| host == "a.test" || CHANGES.load(SeqCst) == 2;
        let again = || {
            CHANGES.fetch_add(1, SeqCst);
        };
        let hosts = || vec!["a.test".to_string(), "b.test".to_string()];
        let limit = Duration::from_secs(20);
        assert_eq!(unknown(hosts(), limit, find, again), None);
        assert_eq!(CHANGES.load(SeqCst), 2);
        // Known already, or nothing to look up.
        assert_eq!(unknown(hosts(), limit, find, again), None);
        assert_eq!(unknown(vec![], limit, |_| false, again), None);
        assert_eq!(CHANGES.load(SeqCst), 2);

        let short = Duration::from_millis(250);
        let never = unknown(hosts(), short, |h| h == "a.test", || ());
        assert_eq!(never.as_deref(), Some("b.test"));
        // A lookup that does not end.
        let slow = |_: &str| {
            std::thread::sleep(Duration::from_secs(5));
            true
        };
        assert!(unknown(hosts(), short, slow, || ()).is_some());
    }

    #[test]
    fn writes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("hosts");
        std::fs::write(&file, "x\n").unwrap();
        assert!(apply(&file, &[both("a.test")]).unwrap());
        assert!(!apply(&file, &[both("a.test")]).unwrap());
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("x\n{BLOCK}")
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        std::fs::write(&file, b"x\0\n\0").unwrap();
        assert!(apply(&file, &[both("a.test")]).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"x\0\n\0");
    }
}
