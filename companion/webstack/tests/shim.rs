//! Runs shims in a data folder, with the test child as each program.

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, Instant};

const CHILD: &str = env!("CARGO_BIN_EXE_webstack-test-child");

struct Data {
    dir: tempfile::TempDir,
}

impl Data {
    fn new(index: Value) -> Data {
        // The name has a space, as on macOS. The folder is near the programs, so
        // the test can link them. A copy can be busy when a different test forks.
        let dir = tempfile::Builder::new()
            .prefix("ws shim-")
            .tempdir_in(env!("CARGO_TARGET_TMPDIR"))
            .unwrap();
        let data = Data { dir };
        std::fs::create_dir(data.path("shims")).unwrap();
        std::fs::create_dir_all(data.path("shop/src")).unwrap();
        let webstack = data.shim("webstack");
        std::fs::hard_link(env!("CARGO_BIN_EXE_webstack"), &webstack).unwrap();
        for name in ["php", "node"] {
            #[cfg(unix)]
            std::os::unix::fs::symlink("webstack", data.shim(name)).unwrap();
            #[cfg(windows)]
            std::fs::hard_link(&webstack, data.shim(name)).unwrap();
        }
        data.write(index);
        data
    }

    fn write(&self, index: Value) {
        // `{shop}` is the folder of the project.
        let shop = self.path("shop").canonicalize().unwrap();
        let shop = shop.to_str().unwrap().trim_start_matches(r"\\?\");
        let shop = serde_json::to_string(shop).unwrap();
        let text = index.to_string().replace("{shop}", shop.trim_matches('"'));
        std::fs::write(self.path("shim-index.json"), text).unwrap();
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn shim(&self, name: &str) -> PathBuf {
        let name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
        self.path("shims").join(name)
    }

    fn run(&self, name: &str, folder: &str, args: &[&str]) -> Output {
        let mut command = Command::new(self.shim(name));
        command.args(args).current_dir(self.path(folder));
        command.env("FROM_TERMINAL", "terminal");
        command.output().unwrap()
    }
}

fn program(argv: &[&str]) -> Value {
    json!({ "title": "PHP 8.3.1", "argv": argv, "env": {}, "optional": false, "default": false })
}

fn scope(programs: Value) -> Value {
    json!({ "path": [], "env": {}, "defaults": {}, "programs": programs })
}

fn index(default: Value, project: Value) -> Value {
    let shop =
        json!({ "id": "shop", "name": "Shop", "root": "{shop}", "url": "", "scope": project });
    json!({ "schema": 1, "default": default, "projects": [shop] })
}

fn stdout(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n")
}

#[test]
fn runs_the_version_of_the_project() {
    let data = Data::new(index(
        scope(json!({ "php": program(&[CHILD, "out:default"]) })),
        json!({
            "path": ["/first folder"],
            "env": { "PHPRC": "/config" },
            "defaults": { "APP_ENV": "local", "FROM_TERMINAL": "project" },
            "programs": { "php": program(&[CHILD, "out:shop"]) },
        }),
    ));
    let args = [
        "env:APP_ENV",
        "env:PHPRC",
        "env:FROM_TERMINAL",
        r#"out:a "b" \ c\"#,
        "out:",
        "env:PATH",
        "exit:7",
    ];
    let out = data.run("php", "shop/src", &args);
    let text = stdout(&out);
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(
        lines[..6],
        ["shop", "local", "/config", "terminal", r#"a "b" \ c\"#, ""]
    );
    assert!(lines[6].starts_with("/first folder"), "{}", lines[6]);
    assert_eq!(out.status.code(), Some(7));

    let out = data.run("php", ".", &["env:APP_ENV"]);
    assert_eq!(stdout(&out), "default\n\n");
}

#[test]
fn gives_all_streams() {
    use std::io::Write;
    use std::process::Stdio;
    let data = Data::new(index(
        scope(json!({ "php": program(&[CHILD]) })),
        scope(json!({})),
    ));
    let mut child = Command::new(data.shim("php"))
        .args(["cat:", "err:problem"])
        .current_dir(data.dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"input").unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(stdout(&out), "input");
    assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "problem");
}

#[test]
fn says_what_is_missing_in_one_line() {
    let data = Data::new(index(
        scope(json!({})),
        scope(json!({ "php": program(&[]) })),
    ));
    let out = data.run("php", "shop", &["-v"]);
    assert_eq!(out.status.code(), Some(127));
    assert_eq!(stdout(&out), "");
    assert_eq!(
        String::from_utf8_lossy(&out.stderr).trim_end(),
        "Webstack: PHP 8.3.1 is not installed. To install it, open the project \"Shop\" in Webstack."
    );
    let gone = data.path("gone");
    data.write(index(
        scope(json!({ "php": program(&[gone.to_str().unwrap()]) })),
        scope(json!({})),
    ));
    let out = data.run("php", ".", &[]);
    let text = String::from_utf8_lossy(&out.stderr).into_owned();
    assert_eq!(out.status.code(), Some(127), "{text}");
    assert!(
        text.contains("does not exist") && text.trim_end().lines().count() == 1,
        "{text}"
    );
}

/// Without a version for the folder, the next program on `PATH` does the work (CLI-13).
#[test]
fn starts_the_next_program_on_path() {
    let data = Data::new(index(scope(json!({})), scope(json!({}))));
    let other = data.path("other");
    std::fs::create_dir(&other).unwrap();
    let system = other.join(format!("php{}", std::env::consts::EXE_SUFFIX));
    std::fs::hard_link(CHILD, &system).unwrap();
    let path = std::env::join_paths([data.path("shims"), other]).unwrap();
    let run = |args: &[&str]| {
        let mut command = Command::new(data.shim("php"));
        command
            .args(args)
            .env("PATH", &path)
            .current_dir(data.dir.path());
        command.output().unwrap()
    };
    let out = run(&["out:system", "exit:3"]);
    assert_eq!(
        (stdout(&out).as_str(), out.status.code()),
        ("system\n", Some(3))
    );
    std::fs::remove_file(data.path("shim-index.json")).unwrap();
    assert_eq!(stdout(&run(&["out:system"])), "system\n");
    std::fs::remove_file(system).unwrap();
    assert_eq!(run(&[]).status.code(), Some(127));
}

#[cfg(windows)]
#[test]
fn starts_a_batch_file() {
    let data = Data::new(index(scope(json!({})), scope(json!({}))));
    let other = data.path("other");
    std::fs::create_dir(&other).unwrap();
    // `%1` has the quotes. Without them, cmd.exe would start `b`.
    std::fs::write(other.join("php.cmd"), "@echo %1\r\n@exit /b 4\r\n").unwrap();
    let path = std::env::join_paths([data.path("shims"), other]).unwrap();
    let out = Command::new(data.shim("php"))
        .arg("a & b")
        .env("PATH", &path)
        .output()
        .unwrap();
    assert_eq!(
        (stdout(&out).as_str(), out.status.code()),
        ("\"a & b\"\n", Some(4))
    );
}

/// The end of the shim is the end of the program (CLI-16).
#[test]
fn ends_with_the_shim() {
    let data = Data::new(index(
        scope(json!({ "php": program(&[CHILD]) })),
        scope(json!({})),
    ));
    let file = data.path("ended");
    let steps = [
        "out:started".into(),
        "sleep:1500".into(),
        format!("append:{}", file.display()),
    ];
    let mut child = Command::new(data.shim("php"))
        .args(&steps)
        .current_dir(data.dir.path())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    let mut out = std::io::BufReader::new(child.stdout.take().unwrap());
    std::io::BufRead::read_line(&mut out, &mut line).unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    std::thread::sleep(Duration::from_millis(2000));
    assert!(!file.exists());
}

/// NFR-3: a shim adds at most 30 ms. This index is larger than that of most users.
#[test]
fn is_fast() {
    let programs: serde_json::Map<String, Value> = (0..15)
        .map(|i| {
            (
                format!("p{i}"),
                program(&["/a/long/path/to/a/program", "/and/to/its/script"]),
            )
        })
        .collect();
    let mut index = index(scope(json!({ "php": program(&[CHILD]) })), scope(json!({})));
    let project = |i| json!({ "id": "p", "name": "P", "root": format!("/sites/{i}"), "url": "", "scope": scope(Value::Object(programs.clone())) });
    index["projects"] = (0..50).map(project).collect();
    let data = Data::new(index);
    let time = |program: &Path| {
        let start = Instant::now();
        let status = Command::new(program)
            .current_dir(data.dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        start.elapsed()
    };
    let php = data.shim("php");
    // One after the other, so that other work of the computer slows down both.
    let (direct, shim): (Vec<_>, Vec<_>) = (0..21)
        .map(|_| (time(Path::new(CHILD)), time(&php)))
        .unzip();
    // The fastest start: other work of the computer can only make a start slower.
    let [direct, shim] = [direct, shim].map(|times| times.into_iter().min().unwrap());
    let added = shim.saturating_sub(direct);
    println!("direct {direct:?}, with the shim {shim:?}");
    assert!(added < Duration::from_millis(30), "a shim adds {added:?}");
}
