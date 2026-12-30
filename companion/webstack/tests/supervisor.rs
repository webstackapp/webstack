//! Integration tests: run `webstack supervise` and talk JSON-RPC over stdio.

use serde_json::{Value, json};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Once;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

struct Sup {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    next_id: u64,
}

impl Sup {
    fn start() -> Sup {
        Self::start_with(&[])
    }

    fn start_in(data: &Path) -> Sup {
        Self::start_with(&["--data".as_ref(), data.as_os_str()])
    }

    fn start_with(args: &[&OsStr]) -> Sup {
        // On Windows, a virus scanner can stop the first start of a new
        // program for 10 seconds. This must not count in the tests.
        static FIRST_START: Once = Once::new();
        FIRST_START.call_once(|| {
            let webstack = (env!("CARGO_BIN_EXE_webstack"), "--version");
            for (program, arg) in [webstack, (CHILD, "exit:0")] {
                let out = Command::new(program).arg(arg).output().unwrap();
                assert!(out.status.success(), "{program}");
            }
        });
        let mut child = Command::new(env!("CARGO_BIN_EXE_webstack"))
            .arg("supervise")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start supervisor");
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let v: Value = serde_json::from_str(&line).expect("stdout line is JSON");
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        let stdin = child.stdin.take();
        Sup {
            child,
            stdin,
            rx,
            next_id: 1,
        }
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{msg}").unwrap();
        stdin.flush().unwrap();
        id
    }

    /// Next message that matches `pred`, within 10 s.
    fn wait_for(&self, pred: impl Fn(&Value) -> bool) -> Value {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            let left = end.saturating_duration_since(Instant::now());
            let v = self.rx.recv_timeout(left).expect("message in time");
            if pred(&v) {
                return v;
            }
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params);
        self.wait_for(|v| v["id"] == id)
    }

    fn wait_state(&self, id: &str, state: &str) -> Value {
        self.wait_for(|v| {
            v["method"] == "proc.state" && v["params"]["id"] == id && v["params"]["state"] == state
        })
    }

    fn wait_exit_event(&self, id: &str) -> Value {
        self.wait_state(id, "exited")
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }

    fn wait_exit(&mut self, within: Duration) -> std::process::ExitStatus {
        let end = Instant::now() + within;
        loop {
            if let Some(st) = self.child.try_wait().unwrap() {
                return st;
            }
            assert!(Instant::now() < end, "supervisor did not exit in time");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Sup {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    // A zombie counts as gone: check /proc on Linux, kill(0) elsewhere.
    #[cfg(target_os = "linux")]
    {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(s) => !s
                .rsplit(')')
                .next()
                .unwrap_or("")
                .trim_start()
                .starts_with('Z'),
            Err(_) => false,
        }
    }
    #[cfg(not(target_os = "linux"))]
    unsafe {
        libc::kill(pid as i32, 0) == 0
    }
}

#[cfg(unix)]
fn wait_gone(pid: u32) -> bool {
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        if !alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[cfg(unix)]
fn long_child() -> Vec<&'static str> {
    vec!["/bin/sleep", "300"]
}
#[cfg(windows)]
fn long_child() -> Vec<&'static str> {
    vec!["C:\\Windows\\System32\\ping.exe", "-n", "300", "127.0.0.1"]
}

#[test]
fn hello_and_errors() {
    let mut s = Sup::start();
    let r = s.call("hello", json!({ "protocol": 1, "app_version": "0.0.0" }));
    assert_eq!(r["result"]["protocol"], 1);
    assert_eq!(r["result"]["pid"], s.child.id());

    let r = s.call("hello", json!({ "protocol": 999, "app_version": "0.0.0" }));
    assert_eq!(r["error"]["data"]["code"], "PROTOCOL_MISMATCH");

    let r = s.call("nope", json!({}));
    assert_eq!(r["error"]["code"], -32601);

    let r = s.call("proc.stop", json!({ "id": "missing" }));
    assert_eq!(r["error"]["data"]["code"], "NOT_FOUND");

    let r = s.call(
        "proc.start",
        json!({ "id": "x", "group": "g", "argv": ["/no/such/program"] }),
    );
    assert_eq!(r["error"]["data"]["code"], "SPAWN_FAILED");

    s.close_stdin();
    assert!(s.wait_exit(Duration::from_secs(5)).success());
}

#[test]
fn start_list_stop() {
    let mut s = Sup::start();
    let r = s.call(
        "proc.start",
        json!({ "id": "t/one", "group": "g", "argv": long_child() }),
    );
    let pid = r["result"]["pid"].as_u64().expect("pid") as u32;

    let r = s.call(
        "proc.start",
        json!({ "id": "t/one", "group": "g", "argv": long_child() }),
    );
    assert_eq!(r["error"]["data"]["code"], "ALREADY_RUNNING");

    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"][0]["id"], "t/one");
    assert_eq!(r["result"]["children"][0]["pid"], pid);

    let r = s.call("proc.stop", json!({ "group": "g" }));
    assert_eq!(r["result"]["stopping"], json!(["t/one"]));
    let ev = s.wait_exit_event("t/one");
    #[cfg(unix)]
    {
        assert_eq!(ev["params"]["signal"], 15);
        assert!(wait_gone(pid));
    }
    #[cfg(windows)]
    let _ = ev;

    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"], json!([]));

    let r = s.call("shutdown", json!({}));
    assert_eq!(r["result"]["ok"], true);
    assert!(s.wait_exit(Duration::from_secs(5)).success());
}

/// stdin closes: the supervisor stops all children, then exits.
#[test]
fn stdin_close_stops_children() {
    let mut s = Sup::start();
    let r = s.call(
        "proc.start",
        json!({ "id": "a", "group": "g", "argv": long_child() }),
    );
    let _pid_a = r["result"]["pid"].as_u64().unwrap() as u32;
    s.close_stdin();
    s.wait_exit_event("a");
    assert!(s.wait_exit(Duration::from_secs(5)).success());
    #[cfg(unix)]
    assert!(wait_gone(_pid_a));
}

/// At a restart, Linux sends the signal to all processes at the same time.
#[cfg(unix)]
#[test]
fn a_signal_stops_the_children_first() {
    let data = tempfile::tempdir().unwrap();
    let stopped = data.path().join("stopped");
    let step = format!("slow-stop:{}", stopped.display());
    let app_log = data.path().join("logs/app/app.log");
    std::fs::create_dir_all(app_log.parent().unwrap()).unwrap();
    std::fs::write(&app_log, "2026-01-01T00:00:00.000Z [info] start\n").unwrap();
    let mut s = Sup::start_in(data.path());
    let log = json!({ "log": { "file": "db.log" } });
    s.call(
        "proc.start",
        child("db", &[&step, "out:up", "sleep:300000"], log),
    );
    wait_file(&data.path().join("db.log"), |t| t.contains("up"));
    // SAFETY: the supervisor runs.
    unsafe { libc::kill(s.child.id() as i32, libc::SIGTERM) };
    let first = s.wait_for(|v| v["params"]["state"] == "stopping" || v["method"] == "session.end");
    assert_eq!(first["method"], "session.end");
    assert!(s.wait_exit(Duration::from_secs(5)).success());
    assert!(stopped.exists());
    // The app can end first, so the companion writes these lines.
    let text = std::fs::read_to_string(&app_log).unwrap();
    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines.len(), 3, "{text}");
    let end = "Z [info] companion: supervisor: ";
    assert!(lines[1].ends_with(&format!("{end}asked to end, stopping all children")));
    assert!(lines[2].ends_with(&format!("{end}all children have stopped")));
}

/// Windows waits for the answer of the window.
#[cfg(windows)]
#[test]
fn the_end_of_the_session_stops_the_children() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetWindowThreadProcessId, SendMessageW, WM_ENDSESSION, WM_QUERYENDSESSION,
    };
    let data = tempfile::tempdir().unwrap();
    let stopped = data.path().join("stopped");
    let step = format!("slow-event:{}", stopped.display());
    let up = data.path().join("up");
    let started = format!("append:{}", up.display());
    let mut s = Sup::start_in(data.path());
    let direct = json!({ "kind": "event", "name": "WebstackTest{pid}" });
    let more = json!({
        "stop": { "method": "command", "argv": [CHILD, "exit:0"], "direct": direct },
    });
    s.call(
        "proc.start",
        child("db", &[&step, &started, "sleep:300000"], more),
    );
    s.call("proc.start", child("web", &["sleep:300000"], json!({})));
    wait_file(&up, |t| !t.is_empty());

    let class = format!("{}\0", webstack_supervisor::session::WINDOW);
    let class: Vec<u16> = class.encode_utf16().collect();
    let supervisor = s.child.id();
    // Other tests have such windows too.
    let find = || {
        let (none, mut window) = (std::ptr::null_mut(), std::ptr::null_mut());
        loop {
            let mut pid = 0;
            // SAFETY: the name ends with NUL, and Windows checks the handles.
            unsafe {
                window = FindWindowExW(none, window, class.as_ptr(), std::ptr::null());
                GetWindowThreadProcessId(window, &mut pid);
            }
            if window.is_null() || pid == supervisor {
                return window;
            }
        }
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut window = find();
    while window.is_null() {
        assert!(Instant::now() < deadline, "the supervisor has no window");
        std::thread::sleep(Duration::from_millis(50));
        window = find();
    }
    // SAFETY: Windows checks the handle.
    unsafe {
        assert_eq!(SendMessageW(window, WM_QUERYENDSESSION, 0, 0), 1);
        // The session does not end, because a program stopped that.
        SendMessageW(window, WM_ENDSESSION, 0, 0);
        assert!(!stopped.exists());
        SendMessageW(window, WM_ENDSESSION, 1, 0);
    }
    assert!(stopped.exists());
    let first = s.wait_for(|v| v["params"]["state"] == "exited" || v["method"] == "session.end");
    assert_eq!(first["method"], "session.end");
    // Windows ends it. If the core would start it again, it could start the servers.
    assert!(s.child.try_wait().unwrap().is_none());
    s.close_stdin();
    assert!(s.wait_exit(Duration::from_secs(2)).success());
}

/// The core crashed, so nobody reads the log of the supervisor.
#[test]
fn a_closed_stderr_does_not_stop_the_shutdown() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_webstack"))
        .arg("supervise")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stderr.take());
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}

/// The stop reaches the whole process group, grandchildren too (PROC-7).
#[cfg(unix)]
#[test]
fn stop_reaches_grandchildren() {
    let dir = std::env::temp_dir().join(format!("ws-sup-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let pidfile = dir.join("grandchild.pid");
    let script = format!("/bin/sleep 300 & echo $! > {}; wait", pidfile.display());
    let mut s = Sup::start();
    s.call(
        "proc.start",
        json!({ "id": "sh", "group": "g", "argv": ["/bin/sh", "-c", script] }),
    );
    let end = Instant::now() + Duration::from_secs(5);
    let gc: u32 = loop {
        if let Some(p) = std::fs::read_to_string(&pidfile)
            .ok()
            .and_then(|t| t.trim().parse().ok())
        {
            break p;
        }
        assert!(Instant::now() < end, "grandchild pid file");
        thread::sleep(Duration::from_millis(20));
    };
    assert!(alive(gc));
    s.close_stdin();
    s.wait_exit(Duration::from_secs(5));
    assert!(wait_gone(gc), "grandchild still runs");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A child that ignores the stop signal is killed after the timeout.
#[cfg(unix)]
#[test]
fn kill_after_timeout() {
    let mut s = Sup::start();
    let r = s.call(
        "proc.start",
        json!({ "id": "stubborn", "group": "g",
                "argv": ["/bin/sh", "-c", "trap '' TERM; while :; do /bin/sleep 1; done"],
                "stop": { "method": "signal", "signal": "TERM", "timeout_ms": 300 } }),
    );
    let pid = r["result"]["pid"].as_u64().unwrap() as u32;
    thread::sleep(Duration::from_millis(200)); // let the trap be set
    let t0 = Instant::now();
    s.call("proc.stop", json!({ "id": "stubborn" }));
    let ev = s.wait_exit_event("stubborn");
    assert_eq!(ev["params"]["signal"], 9);
    assert!(t0.elapsed() >= Duration::from_millis(300));
    assert!(wait_gone(pid));
}

/// Linux: the supervisor is killed hard; the child gets the parent-death
/// signal.
#[cfg(target_os = "linux")]
#[test]
fn supervisor_crash_stops_child() {
    let mut s = Sup::start();
    let r = s.call(
        "proc.start",
        json!({ "id": "a", "group": "g", "argv": long_child() }),
    );
    let pid = r["result"]["pid"].as_u64().unwrap() as u32;
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    assert!(wait_gone(pid), "child still runs after supervisor crash");
}

const CHILD: &str = env!("CARGO_BIN_EXE_webstack-test-child");

/// `proc.start` params for the test child, with extra fields.
fn child(id: &str, steps: &[&str], extra: Value) -> Value {
    let mut argv = vec![CHILD];
    argv.extend(steps);
    let mut p = json!({ "id": id, "group": "g", "argv": argv });
    for (k, v) in extra.as_object().unwrap() {
        p[k] = v.clone();
    }
    p
}

fn free_addr() -> String {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().to_string()
}

fn wait_file(path: &Path, ok: impl Fn(&str) -> bool) -> String {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        if ok(&text) {
            return text;
        }
        assert!(Instant::now() < end, "{}: {text:?}", path.display());
        thread::sleep(Duration::from_millis(20));
    }
}

/// The core reads the log when it gets the end of a command.
#[test]
fn the_log_is_complete_at_the_exit_event() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    for round in 0..5 {
        let log = |id: &str| format!("logs/{id}-{round}.log");
        for n in 0..30 {
            let id = format!("c{n}");
            let extra = json!({ "log": { "file": log(&id) } });
            s.send("proc.start", child(&id, &["out:last", "exit:3"], extra));
        }
        for _ in 0..30 {
            let ev =
                s.wait_for(|v| v["method"] == "proc.state" && v["params"]["state"] == "exited");
            let file = data.path().join(log(ev["params"]["id"].as_str().unwrap()));
            assert_eq!(std::fs::read_to_string(file).unwrap().trim_end(), "last");
        }
    }
}

/// A process that is left has the output open. It must not keep the end back,
/// for example when a server crashes and its workers still run.
#[test]
fn the_exit_event_does_not_wait_for_a_leftover() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let pid = data.path().join("pid");
    let spawn = format!("spawn:{}", pid.display());
    let extra = json!({ "log": { "file": "logs/a.log" } });
    let start = Instant::now();
    s.call("proc.start", child("a", &[&spawn, "exit:0"], extra));
    s.wait_exit_event("a");
    assert!(start.elapsed() < Duration::from_secs(5));
    #[cfg(unix)]
    assert!(wait_gone(
        wait_file(&pid, |t| !t.is_empty()).parse().unwrap()
    ));
}

/// Output goes to the log file, and to the core only while subscribed.
#[test]
fn log_and_subscription() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let p = child(
        "a",
        &[
            "out:first",
            "err:problem",
            "sleep:1500",
            "out:second",
            "sleep:300000",
        ],
        json!({ "log": { "file": "logs/a.log" } }),
    );
    assert!(s.call("proc.start", p)["result"]["pid"].is_u64());
    let log = data.path().join("logs/a.log");
    wait_file(&log, |t| t.contains("first") && t.contains("problem"));

    let r = s.call("proc.subscribe", json!({ "id": "a" }));
    assert_eq!(r["result"]["ok"], true);
    let ev = s.wait_for(|v| v["method"] == "proc.output");
    assert_eq!(ev["params"]["stream"], "stdout");
    let bytes = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        ev["params"]["data"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(String::from_utf8(bytes).unwrap().trim_end(), "second");
    wait_file(&log, |t| t.contains("second"));

    let r = s.call("proc.unsubscribe", json!({ "id": "a" }));
    assert_eq!(r["result"]["ok"], true);
    let r = s.call("proc.subscribe", json!({ "id": "missing" }));
    assert_eq!(r["error"]["data"]["code"], "NOT_FOUND");
}

#[test]
fn environment_is_replaced() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let mut env = json!({ "WS_TEST": "yes" });
    if cfg!(windows) {
        env["SystemRoot"] = std::env::var("SystemRoot").unwrap().into();
    }
    let p = child(
        "a",
        &["env:WS_TEST", "env:CARGO_MANIFEST_DIR", "out:end"],
        json!({ "env": env, "env_clear": true, "log": { "file": "a.log" } }),
    );
    s.call("proc.start", p);
    let text = wait_file(&data.path().join("a.log"), |t| t.contains("end"));
    assert_eq!(text.lines().collect::<Vec<_>>(), ["yes", "", "end"]);
}

#[test]
fn ready_checks() {
    let mut s = Sup::start();
    let addr = free_addr();
    let listen = format!("listen:{addr}");
    let p = child(
        "good",
        &["sleep:300", &listen, "sleep:300000"],
        json!({ "ready": { "tcp": addr } }),
    );
    s.call("proc.start", p);
    s.wait_state("good", "ready");
    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"][0]["state"], "ready");

    // A child that never listens stays up (PRJ-32).
    let p = child(
        "slow",
        &["sleep:300000"],
        json!({ "ready": { "tcp": free_addr(), "timeout_ms": 300 } }),
    );
    s.call("proc.start", p);
    let ev = s.wait_state("slow", "running");
    assert_eq!(ev["params"]["detail"], "not ready after 300 ms");

    // A child that listens after the limit becomes ready later.
    let addr = free_addr();
    let listen = format!("listen:{addr}");
    let p = child(
        "late",
        &["sleep:1500", &listen, "sleep:300000"],
        json!({ "ready": { "tcp": addr, "timeout_ms": 100 } }),
    );
    s.call("proc.start", p);
    let ev = s.wait_state("late", "running");
    assert_eq!(ev["params"]["detail"], "not ready after 100 ms");
    s.wait_state("late", "ready");

    let p = child("bad", &[], json!({ "ready": {} }));
    let r = s.call("proc.start", p);
    assert_eq!(r["error"]["data"]["code"], "INVALID_PARAMS");
}

#[test]
fn restarts_after_failure_then_gives_up() {
    let dir = tempfile::tempdir().unwrap();
    let runs = dir.path().join("runs");
    let mut s = Sup::start();
    let step = format!("append:{}", runs.display());
    let p = child(
        "crash",
        &[&step, "exit:3"],
        json!({ "restart": { "policy": "on-failure", "max_retries": 2, "backoff_ms": [50] } }),
    );
    s.call("proc.start", p);
    let ev = s.wait_state("crash", "backoff");
    assert_eq!(ev["params"]["exit_code"], 3);
    let ev = s.wait_state("crash", "failed");
    assert_eq!(ev["params"]["exit_code"], 3);
    let text = std::fs::read_to_string(&runs).unwrap();
    assert_eq!(text.lines().count(), 3, "one start and two retries");
    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"], json!([]));

    // Exit code 0 is not a failure.
    let p = child(
        "done",
        &["exit:0"],
        json!({ "restart": { "policy": "on-failure" } }),
    );
    s.call("proc.start", p);
    s.wait_exit_event("done");
}

#[test]
fn always_restarts_without_a_limit() {
    let dir = tempfile::tempdir().unwrap();
    let runs = dir.path().join("runs");
    let mut s = Sup::start();
    let step = format!("append:{}", runs.display());
    let p = child(
        "worker",
        &[&step, "exit:0"],
        json!({ "restart": { "policy": "always", "max_retries": 1, "backoff_ms": [10] } }),
    );
    s.call("proc.start", p);
    wait_file(&runs, |t| t.lines().count() >= 4);
    // A stop also works in the middle of the restarts.
    // During a wait the event comes before the response, so do not use `call`.
    s.send("proc.stop", json!({ "id": "worker" }));
    s.wait_exit_event("worker");
    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"], json!([]));
}

#[test]
fn stop_during_backoff() {
    let mut s = Sup::start();
    let p = child(
        "crash",
        &["exit:1"],
        json!({ "restart": { "policy": "on-failure", "backoff_ms": [60_000] } }),
    );
    s.call("proc.start", p);
    s.wait_state("crash", "backoff");
    s.close_stdin();
    assert!(s.wait_exit(Duration::from_secs(5)).success());
}

#[test]
fn restart_on_request() {
    let mut s = Sup::start();
    let r = s.call("proc.start", child("a", &["sleep:300000"], json!({})));
    let first = r["result"]["pid"].as_u64().unwrap();
    let r = s.call("proc.restart", json!({ "id": "a" }));
    let second = r["result"]["pid"].as_u64().expect("new pid");
    assert_ne!(first, second);
    let r = s.call("proc.list", json!({}));
    assert_eq!(r["result"]["children"][0]["pid"], second);
    let r = s.call("proc.restart", json!({ "id": "missing" }));
    assert_eq!(r["error"]["data"]["code"], "NOT_FOUND");
}

/// The stop program gets the pid and its extra environment.
#[test]
fn stop_command() {
    let dir = tempfile::tempdir().unwrap();
    let mark = dir.path().join("stopped");
    let mut s = Sup::start();
    let append = format!("append:{}", mark.display());
    let p = child(
        "db",
        &["sleep:300000"],
        json!({ "stop": { "method": "command", "argv": [CHILD, append], "timeout_ms": 500 } }),
    );
    s.call("proc.start", p);
    s.call("proc.stop", json!({ "id": "db" }));
    // This stop program does nothing to the child, so the timeout ends it.
    s.wait_exit_event("db");
    assert!(mark.exists());

    let p = child("x", &[], json!({ "stop": { "method": "command" } }));
    let r = s.call("proc.start", p);
    assert_eq!(r["error"]["data"]["code"], "INVALID_PARAMS");
}

/// `run/supervisor.json` follows the children.
#[test]
fn state_file() {
    let data = tempfile::tempdir().unwrap();
    let file = data.path().join("run/supervisor.json");
    let read = || -> Value { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };
    let mut s = Sup::start_in(data.path());
    let r = s.call("proc.start", child("a", &["sleep:300000"], json!({})));
    let state = read();
    assert_eq!(state["companion_pid"], s.child.id());
    assert_eq!(state["children"][0]["pid"], r["result"]["pid"]);
    let exe = state["children"][0]["exe"].as_str().unwrap();
    assert!(exe.contains("webstack-test-child"), "{exe}");
    s.close_stdin();
    s.wait_exit(Duration::from_secs(5));
    assert_eq!(read()["children"], json!([]));
}

/// A child that survives a crash of the supervisor is stopped at the next
/// start, but only if its program is in `<data>/builds/`.
/// The last supervisor still stops its children, so the next one waits.
#[cfg(unix)]
#[test]
fn next_start_waits_for_the_last_run() {
    let data = tempfile::tempdir().unwrap();
    let stopped = data.path().join("stopped");
    let step = format!("slow-stop:{}", stopped.display());
    let mut first = Sup::start_in(data.path());
    let p = child(
        "db",
        &[&step, "out:up", "sleep:300000"],
        json!({ "log": { "file": "db.log" } }),
    );
    first.call("proc.start", p);
    wait_file(&data.path().join("db.log"), |t| t.contains("up"));
    first.close_stdin();
    let mut second = Sup::start_in(data.path());
    second.call("proc.list", json!({}));
    assert!(stopped.exists());
    assert!(first.wait_exit(Duration::from_secs(1)).success());
}

#[cfg(target_os = "linux")]
#[test]
fn next_start_stops_leftovers() {
    let data = tempfile::tempdir().unwrap();
    let builds = data.path().join("builds/test/1.0-1");
    std::fs::create_dir_all(&builds).unwrap();
    let exe = builds.join("server");
    std::fs::copy(CHILD, &exe).unwrap();

    let mut s = Sup::start_in(data.path());
    let mark = data.path().join("up");
    // It ignores the parent-death signal.
    let steps = json!([
        "ignore:TERM",
        format!("append:{}", mark.display()),
        "sleep:300000"
    ]);
    let mut pids = vec![];
    for (id, program) in [("ours", exe.to_str().unwrap()), ("other", CHILD)] {
        let mut argv = vec![json!(program)];
        argv.extend(steps.as_array().unwrap().iter().cloned());
        let r = s.call(
            "proc.start",
            json!({ "id": id, "group": "g", "argv": argv }),
        );
        pids.push(r["result"]["pid"].as_u64().unwrap() as u32);
    }
    wait_file(&mark, |t| t.lines().count() == 2);
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    thread::sleep(Duration::from_millis(200));
    assert!(alive(pids[0]) && alive(pids[1]));

    let mut s = Sup::start_in(data.path());
    s.call("hello", json!({ "protocol": 1, "app_version": "0.0.0" }));
    // The supervisor does not wait after SIGKILL.
    let (ours, other) = (!wait_gone(pids[0]), alive(pids[1]));
    unsafe { libc::kill(pids[1] as i32, libc::SIGKILL) };
    assert!(!ours, "the leftover still runs");
    assert!(other, "a program outside the data folder was stopped");
}

/// Servers of the app that a different process started (LOG-6).
#[test]
fn finds_and_stops_leftovers() {
    let data = tempfile::tempdir().unwrap();
    let builds = data.path().join("builds/test/1.0-1");
    std::fs::create_dir_all(&builds).unwrap();
    let [server, tool] = ["server", "tool"].map(|name| {
        let exe = builds.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        std::fs::copy(CHILD, &exe).unwrap();
        exe
    });
    let mut s = Sup::start_in(data.path());
    let argv = json!([server, "sleep:300000"]);
    let r = s.call(
        "proc.start",
        json!({ "id": "a", "group": "g", "argv": argv }),
    );
    let own = r["result"]["pid"].as_u64().unwrap() as u32;
    let mut started = [&server, &tool, Path::new(CHILD)]
        .map(|exe| Command::new(exe).arg("sleep:300000").spawn().unwrap());

    // The last one is not in the folder of the builds.
    let programs = json!({ "programs": [server, builds.join("missing"), CHILD] });
    let r = s.call("proc.leftovers", programs.clone());
    let stopped = s.call("proc.stop-leftovers", programs);
    let ended = started.each_mut().map(|c| c.try_wait().unwrap().is_some());
    for c in &mut started {
        let _ = c.kill();
        let _ = c.wait();
    }
    let name = server.file_name().unwrap().to_str().unwrap();
    let expected = json!([{ "pid": started[0].id(), "program": name }]);
    assert_eq!(r["result"]["processes"], expected);
    assert_eq!(stopped["result"]["processes"], json!([]));
    assert_eq!(ended, [true, false, false]);
    let list = s.call("proc.list", json!({}));
    assert_eq!(list["result"]["children"][0]["pid"], own);
}

/// The guard reports on its pipe and stops the child when its parent is gone.
/// The supervisor uses it on macOS only.
#[cfg(unix)]
#[test]
fn guard_stops_the_child_without_a_parent() {
    let dir = tempfile::tempdir().unwrap();
    let report = dir.path().join("report");
    // The shell starts the guard in the background and ends.
    let script = format!(
        "'{}' guard --fd 5 -- '{CHILD}' spawn:'{}' sleep:300000 5>'{}' & sleep 1",
        env!("CARGO_BIN_EXE_webstack"),
        dir.path().join("grandchild").display(),
        report.display(),
    );
    let status = Command::new("/bin/sh").args(["-c", &script]).status();
    assert!(status.unwrap().success());
    // The guard can write a line in parts.
    let text = wait_file(&report, |t| t.matches('\n').count() == 2);
    let mut lines = text.lines();
    let pid: u32 = lines.next().unwrap()["pid ".len()..].parse().unwrap();
    assert_eq!(lines.next(), Some("signal 15"));
    assert!(wait_gone(pid));
    let grandchild = std::fs::read_to_string(dir.path().join("grandchild")).unwrap();
    assert!(wait_gone(grandchild.parse().unwrap()));
}

/// `proc.start` params for a command line of the user.
fn shell(id: &str, line: &str, extra: Value) -> Value {
    let mut p = child(id, &[], extra);
    p["argv"] = json!([]);
    p["shell"] = json!(line);
    p
}

/// The shell of the system reads the line, with quotes and operators (PROC-2).
#[test]
fn a_command_line() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let line = format!(r#""{CHILD}" "out:a  b" && "{CHILD}" stdin:end exit:3"#);
    let p = shell("a", &line, json!({ "log": { "file": "a.log" } }));
    assert!(s.call("proc.start", p)["result"]["pid"].is_u64());
    assert_eq!(s.wait_exit_event("a")["params"]["exit_code"], 3);
    let text = wait_file(&data.path().join("a.log"), |t| t.contains("end"));
    assert_eq!(text.lines().collect::<Vec<_>>(), ["a  b", "end"]);
    let mut both = shell("b", "x", json!({}));
    both["argv"] = json!(["x"]);
    let r = s.call("proc.start", both);
    assert_eq!(r["error"]["data"]["code"], "INVALID_PARAMS");
}

/// PostgreSQL refuses administrator rights. Without these rights, this
/// test starts the program directly.
#[cfg(windows)]
#[test]
fn a_child_without_administrator_rights() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let log = json!({ "limited": true, "env": { "WS_TEST": "x" }, "log": { "file": "a.log" } });
    let steps = [
        "admin:",
        r#"out:a "b" c\"#,
        "env:WS_TEST",
        "stdin:end",
        "exit:300",
    ];
    s.call("proc.start", child("a", &steps, log));
    assert_eq!(s.wait_exit_event("a")["params"]["exit_code"], 300);
    let text = wait_file(&data.path().join("a.log"), |t| t.contains("end"));
    let wanted = ["admin false", r#"a "b" c\"#, "x", "end"];
    assert_eq!(text.lines().collect::<Vec<_>>(), wanted);

    let address = free_addr();
    let listen = format!("listen:{address}");
    let ready = json!({ "limited": true, "ready": { "tcp": address } });
    s.call("proc.start", child("b", &[&listen, "sleep:300000"], ready));
    s.wait_state("b", "ready");
    s.call("proc.stop", json!({ "id": "b" }));
    s.wait_exit_event("b");
    let end = Instant::now() + Duration::from_secs(5);
    while std::net::TcpStream::connect(&address).is_ok() {
        assert!(Instant::now() < end, "the program still runs");
        thread::sleep(Duration::from_millis(50));
    }
}

/// Some programs that watch files stop when stdin closes.
#[test]
fn stdin_stays_open() {
    let mut s = Sup::start();
    let line = format!(r#""{CHILD}" stdin:end"#);
    s.call(
        "proc.start",
        shell("a", &line, json!({ "open_stdin": true })),
    );
    s.call("proc.start", shell("b", &line, json!({})));
    s.wait_exit_event("b");
    let list = s.call("proc.list", json!({}));
    assert_eq!(list["result"]["children"][0]["id"], "a");
    s.call("proc.stop", json!({ "id": "a" }));
    s.wait_exit_event("a");
}

/// The shell ends at once, but the programs that it started have time to stop.
#[cfg(unix)]
#[test]
fn the_tree_of_a_command_stops_slowly() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let (up, mark) = (data.path().join("up"), data.path().join("mark"));
    let line = format!(
        "'{CHILD}' 'slow-stop:{}' 'append:{}' sleep:300000 & wait",
        mark.display(),
        up.display()
    );
    s.call("proc.start", shell("a", &line, json!({})));
    let pid = wait_file(&up, |t| t.ends_with('\n'));
    s.call("proc.stop", json!({ "id": "a" }));
    s.wait_exit_event("a");
    assert_eq!(std::fs::read_to_string(&mark).unwrap(), "stopped");
    assert!(!alive(pid.trim().parse().unwrap()));
}

/// The parent-death signal does not reach the programs of a shell.
#[cfg(unix)]
#[test]
fn supervisor_crash_stops_the_tree_of_a_command() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let up = data.path().join("up");
    let line = format!("'{CHILD}' 'append:{}' sleep:300000 & wait", up.display());
    s.call("proc.start", shell("a", &line, json!({})));
    let pid = wait_file(&up, |t| t.ends_with('\n'));
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    assert!(wait_gone(pid.trim().parse().unwrap()));
}

/// The time limit of a command that has ended needs no thread.
#[cfg(target_os = "linux")]
#[test]
fn commands_leave_no_threads() {
    let mut s = Sup::start();
    let status = format!("/proc/{}/status", s.child.id());
    let threads = || {
        let text = std::fs::read_to_string(&status).unwrap();
        let line = text.lines().find(|l| l.starts_with("Threads:")).unwrap();
        line["Threads:".len()..].trim().parse::<usize>().unwrap()
    };
    let run = json!({ "argv": [CHILD, "exit:0"], "timeout_ms": 60_000 });
    s.call("proc.run", run.clone());
    let before = threads();
    for _ in 0..20 {
        s.call("proc.run", run.clone());
    }
    // The last threads can still end.
    assert!(
        threads() < before + 10,
        "{before} threads, then {}",
        threads()
    );
}

/// `proc.run` returns the output and the exit code.
#[test]
fn run_a_command() {
    let mut s = Sup::start();
    let run = |steps: &[&str], timeout: u64| {
        let mut argv = vec![CHILD];
        argv.extend(steps);
        json!({ "argv": argv, "timeout_ms": timeout })
    };
    let r = s.call("proc.run", run(&["out:good", "err:bad", "exit:4"], 10_000));
    assert_eq!(r["result"]["exit_code"], 4);
    assert_eq!(r["result"]["stdout"].as_str().unwrap().trim_end(), "good");
    assert_eq!(r["result"]["stderr"].as_str().unwrap().trim_end(), "bad");
    assert_eq!(r["result"]["timed_out"], false);

    let r = s.call("proc.run", run(&["out:x", "sleep:300000"], 300));
    assert_eq!(r["result"]["timed_out"], true);
    assert_eq!(r["result"]["stdout"].as_str().unwrap().trim_end(), "x");

    let input = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(input.path(), "from a file").unwrap();
    let mut cat = run(&["cat:"], 10_000);
    cat["stdin"] = json!(input.path());
    let r = s.call("proc.run", cat);
    assert_eq!(r["result"]["stdout"], "from a file");
    let r = s.call("proc.run", run(&["cat:"], 10_000));
    assert_eq!(r["result"]["stdout"], "");

    let r = s.call("proc.run", json!({ "argv": ["/no/such/program"] }));
    assert_eq!(r["error"]["data"]["code"], "SPAWN_FAILED");

    // A command that still runs does not block the end of the supervisor.
    s.send("proc.run", run(&["sleep:300000"], 300_000));
    s.close_stdin();
    assert!(s.wait_exit(Duration::from_secs(5)).success());
}

/// The reload signal goes to the child only.
#[cfg(unix)]
#[test]
fn reload_by_signal() {
    let dir = tempfile::tempdir().unwrap();
    let mark = dir.path().join("mark");
    // The shell notes HUP. The `sleep` of the same group would end on HUP.
    let script = format!(
        "trap 'echo reload >> {0}' HUP; /bin/sleep 300 & echo $! > {0}; while :; do wait; done",
        mark.display()
    );
    let mut s = Sup::start();
    let p = json!({ "id": "web", "group": "g", "argv": ["/bin/sh", "-c", script],
                    "reload": { "method": "signal", "signal": "HUP" } });
    s.call("proc.start", p);
    let sleeper: u32 = wait_file(&mark, |t| t.ends_with('\n'))
        .trim()
        .parse()
        .unwrap();
    let r = s.call("proc.reload", json!({ "id": "web" }));
    assert_eq!(r["result"]["ok"], true);
    wait_file(&mark, |t| t.contains("reload"));
    assert!(alive(sleeper));

    s.call("proc.start", child("plain", &["sleep:300000"], json!({})));
    let r = s.call("proc.reload", json!({ "id": "plain" }));
    assert_eq!(r["error"]["data"]["code"], "NOT_SUPPORTED");
}

#[test]
fn port_check() {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let mut s = Sup::start();
    let r = s.call("port.check", json!({ "host": "127.0.0.1", "port": port }));
    assert_eq!(r["result"]["free"], false);
    assert_eq!(r["result"]["pid"], std::process::id());
    drop(l);
    let r = s.call("port.check", json!({ "host": "127.0.0.1", "port": port }));
    assert_eq!(r["result"], json!({ "free": true, "denied": false }));
    let r = s.call("port.check", json!({ "host": "example.com", "port": 1 }));
    assert_eq!(r["error"]["data"]["code"], "INVALID_PARAMS");
}

/// stdout and stderr can have their own files.
#[test]
fn two_log_files() {
    let data = tempfile::tempdir().unwrap();
    let mut s = Sup::start_in(data.path());
    let log = json!({ "log": { "file": "access.log", "stderr_file": "error.log" } });
    s.call("proc.start", child("a", &["out:hit", "err:oops"], log));
    s.wait_exit_event("a");
    let text = wait_file(&data.path().join("access.log"), |t| !t.is_empty());
    assert_eq!(text.trim_end(), "hit");
    let text = wait_file(&data.path().join("error.log"), |t| !t.is_empty());
    assert_eq!(text.trim_end(), "oops");
}
