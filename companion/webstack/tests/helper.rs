//! Hosts file, ports and the installed helper, on the real system.
//!
//! These tests change the hosts file and install a root service, so they run
//! only on demand and leave no change. macOS and Linux need `sudo` without a
//! password; Windows needs an administrator:
//!
//! `cargo test -p webstack --test helper -- --ignored`

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::ToSocketAddrs;
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

const EXE: &str = env!("CARGO_BIN_EXE_webstack");
const HOST: &str = "webstack-helper-check.test";

struct Companion {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    id: u64,
}

impl Companion {
    fn start(data: &Path) -> Self {
        let mut child = Command::new(EXE)
            .args(["supervise".as_ref(), "--data".as_ref(), data.as_os_str()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        Companion {
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            child,
            id: 0,
        }
    }

    /// The next message that matches.
    fn wait(&mut self, matches: impl Fn(&Value) -> bool) -> Value {
        loop {
            let mut line = String::new();
            assert_ne!(self.stdout.read_line(&mut line).unwrap(), 0, "no answer");
            let v: Value = serde_json::from_str(&line).unwrap();
            if matches(&v) {
                return v;
            }
            // Shown if the test fails.
            print!("{line}");
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        let id = self.id;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        writeln!(self.stdin, "{msg}").unwrap();
        self.wait(|v| v["id"] == id)
    }

    fn ok(&mut self, method: &str, params: Value) -> Value {
        let v = self.call(method, params);
        assert!(v.get("error").is_none(), "{method}: {v}");
        v["result"].clone()
    }
}

impl Drop for Companion {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn hosts_file() -> Vec<u8> {
    let path = if cfg!(windows) {
        r"C:\Windows\System32\drivers\etc\hosts"
    } else {
        "/etc/hosts"
    };
    std::fs::read(path).unwrap()
}

fn check_hosts(c: &mut Companion) {
    let entries = json!([{ "host": HOST, "v4": true, "v6": true }]);
    assert!((HOST, 80).to_socket_addrs().is_err());
    c.ok("hosts.apply", json!({ "entries": entries }));
    let state = c.ok("hosts.read", json!({}));
    assert_eq!(state, json!({ "entries": entries, "block_ok": true }));
    // At once, also after the failed lookup (DOM-15).
    let mut addrs = (HOST, 80).to_socket_addrs().unwrap();
    assert!(addrs.all(|a| a.ip().is_loopback()));
}

/// Programs look up the name all the time, as a browser can. Windows must not
/// keep the answer from before the change (DOM-15).
#[cfg(windows)]
fn check_busy_name(c: &mut Companion) {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use std::time::Duration;
    const BUSY: &str = "webstack-busy-check.test";
    let entries = json!([{ "host": BUSY, "v4": true, "v6": true }]);
    let stop = AtomicBool::new(false);
    std::thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                while !stop.load(SeqCst) {
                    let _ = (BUSY, 80).to_socket_addrs();
                    std::thread::sleep(Duration::from_millis(5));
                }
            });
        }
        let known = (0..5).all(|_| {
            c.ok("hosts.apply", json!({ "entries": [] }));
            std::thread::sleep(Duration::from_millis(500));
            let r = c.call("hosts.apply", json!({ "entries": entries }));
            r.get("error").is_none() && (BUSY, 80).to_socket_addrs().is_ok()
        });
        // Before the check, so the threads end.
        stop.store(true, SeqCst);
        c.ok("hosts.apply", json!({ "entries": [] }));
        assert!(known, "Windows does not find the name");
    });
}

#[test]
#[ignore = "changes the hosts file"]
#[cfg(windows)]
fn hosts_on_windows() {
    let data = tempfile::tempdir().unwrap();
    let before = hosts_file();
    let mut c = Companion::start(data.path());
    check_hosts(&mut c);
    c.ok("hosts.apply", json!({ "entries": [] }));
    assert_eq!(hosts_file(), before);
    check_busy_name(&mut c);
    assert_eq!(hosts_file(), before);
    let ports = c.ok("ports.acquire", json!({ "http": 80, "https": 443 }));
    assert_eq!(ports, json!({ "mode": "direct", "map": [] }));
}

#[test]
#[ignore = "installs a root service"]
#[cfg(unix)]
fn installed_helper() {
    use std::io::Read;
    use std::net::TcpStream;
    use std::time::{Duration, Instant};

    let data = tempfile::tempdir().unwrap();
    let before = hosts_file();
    let mut c = Companion::start(data.path());
    assert_eq!(c.ok("helper.status", json!({}))["installed"], false);
    let missing = c.call("ports.acquire", json!({ "http": 80, "https": 443 }));
    assert_eq!(missing["error"]["data"]["code"], "HELPER_MISSING");

    // `helper.install` runs the same command behind the admin dialog.
    // SAFETY: plain syscall.
    let uid = unsafe { libc::getuid() }.to_string();
    let status = Command::new("sudo")
        .args(["-n", EXE, "helper", "install", "--uid", &uid])
        .status()
        .unwrap();
    assert!(status.success());
    let end = Instant::now() + Duration::from_secs(20);
    while Instant::now() < end {
        if c.ok("helper.status", json!({}))["responding"] == true {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let status = c.ok("helper.status", json!({}));
    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        status,
        json!({ "installed": true, "responding": true, "outdated": false, "other_user": false, "version": version })
    );

    check_hosts(&mut c);

    let ports = c.ok("ports.acquire", json!({ "http": 80, "https": 443 }));
    assert_eq!(ports["mode"], "helper");
    let again = c.ok("ports.acquire", json!({ "http": 80, "https": 443 }));
    assert_eq!(again, ports, "the companion keeps the sockets");
    let mut argv = vec![env!("CARGO_BIN_EXE_webstack-test-child").to_string()];
    let map = ports["map"].as_array().unwrap();
    argv.extend(map.iter().map(|m| format!("fd:{}", m["fd"])));
    argv.push("sleep:300000".into());
    c.ok(
        "proc.start",
        json!({ "id": "router", "group": "router", "argv": argv, "sockets": true }),
    );
    let ask_all = |c: &mut Companion| {
        for m in map {
            let (addr, port) = (m["addr"].as_str().unwrap(), m["port"].as_u64().unwrap());
            let mut s = TcpStream::connect((addr, port as u16)).unwrap();
            let mut text = String::new();
            // A broken socket takes the connection, but nobody answers.
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            if let Err(e) = s.read_to_string(&mut text) {
                // Reads the output of the child.
                c.ok("helper.status", json!({}));
                panic!("no answer on {addr}:{port}: {e}");
            }
            assert_eq!(text, format!("{port}"));
        }
    };
    ask_all(&mut c);
    // A restart needs no helper call.
    c.ok("proc.restart", json!({ "id": "router" }));
    ask_all(&mut c);

    #[cfg(target_os = "linux")]
    check_ca(&mut c);
    #[cfg(target_os = "macos")]
    check_program_of_root(&mut c);

    c.ok("helper.uninstall", json!({}));
    assert_eq!(hosts_file(), before);
    let status = c.ok("helper.status", json!({}));
    let gone =
        json!({ "installed": false, "responding": false, "outdated": false, "other_user": false });
    assert_eq!(status, gone);
    for path in [
        "/etc/webstack",
        "/usr/local/libexec/webstack-helper",
        "/etc/systemd/system/webstack-helper.service",
        "/Library/PrivilegedHelperTools/dev.webstack.helper",
        "/Library/LaunchDaemons/dev.webstack.helper.plist",
    ] {
        assert!(!Path::new(path).exists(), "{path} is left");
    }
}

/// macOS does not show the sockets of root to this user (PRJ-35).
#[cfg(target_os = "macos")]
fn check_program_of_root(c: &mut Companion) {
    const PORT: u16 = 47_991;
    let mut root = Command::new("sudo")
        .args(["-n", "/usr/bin/nc", "-lk", "127.0.0.1", &PORT.to_string()])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut check;
    loop {
        check = c.ok("port.check", json!({ "host": "127.0.0.1", "port": PORT }));
        if check["free"] == false || std::time::Instant::now() > end {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    // This user cannot stop a process of root.
    let name = format!("nc -lk 127.0.0.1 {PORT}");
    let _ = Command::new("sudo")
        .args(["-n", "pkill", "-f", &name])
        .status();
    let _ = root.wait();
    assert_eq!(check["program"], "nc", "{check}");
}

/// System store and Firefox policy.
#[cfg(target_os = "linux")]
fn check_ca(c: &mut Companion) {
    use webstack_helper::client::{ca_install, ca_remove};
    let ca = include_str!("../../helper/tests/ca.pem");
    let trusted = || {
        let bundle = std::fs::read_to_string("/etc/ssl/certs/ca-certificates.crt").unwrap();
        bundle.contains(ca.trim())
    };
    let policy = Path::new("/etc/firefox/policies/policies.json");
    assert!(!trusted());
    for _ in 0..2 {
        assert_eq!(ca_install(ca).unwrap(), ["system", "firefox-policy"]);
        assert!(trusted());
        let text = std::fs::read_to_string(policy).unwrap();
        assert!(text.contains("/etc/webstack/ca.crt"));
        assert!(Path::new("/etc/webstack/ca.crt").exists());
    }
    for _ in 0..2 {
        ca_remove().unwrap();
        assert!(!trusted());
        assert!(!policy.exists());
    }
    assert!(ca_install("not a certificate").is_err());

    // The certificate methods use the helper for both stores.
    for (method, state) in [
        ("trust.install", "trusted"),
        ("trust.remove", "not-trusted"),
    ] {
        let r = c.ok(method, json!({ "store": "system" }));
        assert_eq!(r["state"], state, "{r}");
        let all = c.ok("trust.status", json!({}));
        assert_eq!(all["stores"][1]["store"], "firefox-policy");
        assert_eq!(all["stores"][1]["state"], state, "{all}");
    }
}
