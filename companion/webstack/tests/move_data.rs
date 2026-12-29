//! `webstack move-data`.

use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use tempfile::TempDir;

struct Test {
    /// Goes away with this value.
    _dir: TempDir,
    old: PathBuf,
    new: PathBuf,
}

fn write(path: &Path, text: impl AsRef<[u8]>) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

impl Test {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let test = Self {
            old: root.join("old"),
            new: root.join("the new disk").join("data"),
            _dir: dir,
        };
        write(&test.old.join("settings.json"), "{\"schema\":1}");
        write(&test.old.join("data/mysql-1/shop/orders.ibd"), "rows");
        write(&test.new.join(".webstack-move"), "");
        test
    }

    fn start(&self) -> Child {
        Command::new(env!("CARGO_BIN_EXE_webstack"))
            .arg("move-data")
            .args([&self.old, &self.new])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    /// Does not close stdin before the end.
    fn run(&self) -> Output {
        let mut child = self.start();
        let stdin = child.stdin.take();
        let out = child.wait_with_output().unwrap();
        drop(stdin);
        out
    }

    fn error(&self) -> String {
        let out = self.run();
        assert_eq!(out.status.code(), Some(1));
        let last = String::from_utf8(out.stdout).unwrap();
        let last: Value = serde_json::from_str(last.lines().last().unwrap()).unwrap();
        last["error"].as_str().unwrap().into()
    }

    /// The new folder has only the file that the app made.
    fn new_is_empty(&self) -> bool {
        let names: Vec<_> = fs::read_dir(&self.new)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        names == [".webstack-move"]
    }
}

#[test]
fn copies_what_the_app_cannot_make_again() {
    let t = Test::new();
    let old = |path: &str| t.old.join(path);
    let copied = [
        "builds/php/8.4.1-1/bin/php",
        "npm/lib/node_modules/a/index.js",
        "ca/root-key.pem",
        "projects/shop.json",
        "instances/mysql-1.json",
        "logs/app/app.log",
        "run/last-running.json",
    ];
    let left = [
        "downloads/a.part",
        "shims/php",
        "shim-index.json",
        "builds/php/.tmp-8.4.2-1/bin/php",
        "projects/blog/index.php",
        "run/supervisor.json",
        "run/projects/shop/tmp/upload",
        "run/nginx.pid",
        "the user/notes.txt",
    ];
    for path in copied.iter().chain(&left) {
        write(&old(path), path);
    }
    write(
        &old("builds/php/8.4.1-1/build.json"),
        "{\"relocated\":null}",
    );
    // A part of an earlier copy.
    write(&t.new.join("data/mysql-1/other.ibd"), "x");

    let out = t.run();
    assert_eq!(out.status.code(), Some(0));
    let last = String::from_utf8(out.stdout).unwrap();
    assert_eq!(last.lines().last(), Some("{\"percent\":100}"));
    for path in copied {
        assert_eq!(fs::read_to_string(t.new.join(path)).unwrap(), path);
    }
    for path in left {
        assert!(!t.new.join(path).exists(), "{path}");
    }
    assert!(t.new.join("settings.json").exists());
    assert!(!t.new.join("data/mysql-1/other.ibd").exists());
    // The old folder is complete until the app deletes it.
    assert!(old("data/mysql-1/shop/orders.ibd").exists());

    // The user wants the old folder.
    let clear = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_webstack"));
        let command = command.args(["move-data", "--clear"]).arg(&t.new);
        command.output().unwrap().status.success()
    };
    assert!(clear());
    assert!(t.new_is_empty());
    // It is a data folder after the move.
    fs::remove_file(t.new.join(".webstack-move")).unwrap();
    write(&t.new.join("data/a"), "");
    assert!(!clear());
    assert!(t.new.join("data/a").exists());
}

#[test]
fn corrects_the_path_in_config_files_and_builds() {
    let t = Test::new();
    let (old, new) = (t.old.to_str().unwrap(), t.new.to_str().unwrap());
    let text = |data: &str| format!("include {data}/config/a.conf\nroot {data}/projects/shop\n");
    // The projects of the user do not move.
    let moved = format!("include {new}/config/a.conf\nroot {old}/projects/shop\n");
    let config = "config/projects/shop/user/nginx/server.conf";
    let database = "data/mysql-1/my.cnf";
    let extension = "config/projects/shop/extensions/a/a.so";
    for path in [config, database, extension, "logs/router.log"] {
        write(&t.old.join(path), text(old));
    }
    let build = |data: &Path| {
        let dir = data.join("builds").join("nginx").join("1.28.0-1");
        dir.to_str().unwrap().to_owned()
    };
    let prefix = build(&t.old);
    write(&t.old.join("builds/nginx/1.28.0-1/bin/nginx"), {
        format!("a\0{prefix}/conf{}\0b", "\0".repeat(200 - prefix.len()))
    });
    let record = json!({ "relocated": { "prefix": prefix, "files": [
        { "path": "bin/nginx", "mode": "binary", "placeholder": "p".repeat(200) },
    ] } });
    write(
        &t.old.join("builds/nginx/1.28.0-1/build.json"),
        record.to_string(),
    );
    // A build of an earlier version does not tell where its path is.
    write(&t.old.join("builds/valkey/8.1.0-1/build.json"), "{}");

    assert_eq!(t.run().status.code(), Some(0));
    let read = |path: &str| fs::read_to_string(t.new.join(path)).unwrap();
    assert_eq!(read(config), moved);
    assert_eq!(read(database), moved);
    assert_eq!(read(extension), text(old));
    assert_eq!(read("logs/router.log"), text(old));
    let prefix = build(&t.new);
    assert!(read("builds/nginx/1.28.0-1/bin/nginx").starts_with(&format!("a\0{prefix}/conf\0")));
    let record: Value = serde_json::from_str(&read("builds/nginx/1.28.0-1/build.json")).unwrap();
    assert_eq!(record["relocated"]["prefix"], prefix);
    assert_eq!(
        t.new.join("builds/valkey/8.1.0-1").exists(),
        !cfg!(target_os = "linux")
    );
}

#[cfg(unix)]
#[test]
fn keeps_links_rights_and_times() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::time::{Duration, SystemTime};
    let t = Test::new();
    let old = |path: &str| t.old.join(path);
    write(&old("npm/lib/a.js"), "a");
    fs::create_dir_all(old("npm/bin")).unwrap();
    symlink("../lib/a.js", old("npm/bin/a")).unwrap();
    symlink(old("npm/lib/a.js"), old("npm/bin/b")).unwrap();
    symlink("/dev/null", old("npm/bin/c")).unwrap();
    write(&old("ca/root-key.pem"), "key");
    let mode = |path: &Path, mode| {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    };
    mode(&old("ca/root-key.pem"), 0o400);
    // PostgreSQL starts only with this mode.
    mode(&old("data/mysql-1"), 0o700);
    mode(&old("npm/lib"), 0o500);
    let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let table = old("data/mysql-1/shop/orders.ibd");
    let file = fs::File::options().write(true).open(&table).unwrap();
    file.set_modified(time).unwrap();
    let _socket = std::os::unix::net::UnixListener::bind(old("data/mysql-1/s")).unwrap();

    let out = t.run();
    mode(&old("npm/lib"), 0o700);
    assert_eq!(out.status.code(), Some(0));
    let link = |path: &str| fs::read_link(t.new.join(path)).unwrap();
    assert_eq!(link("npm/bin/a"), Path::new("../lib/a.js"));
    assert_eq!(link("npm/bin/b"), t.new.join("npm/lib/a.js"));
    assert_eq!(link("npm/bin/c"), Path::new("/dev/null"));
    let mode_of = |path: &str| {
        let meta = fs::metadata(t.new.join(path)).unwrap();
        meta.permissions().mode() & 0o777
    };
    assert_eq!(mode_of("ca/root-key.pem"), 0o400);
    assert_eq!(mode_of("data/mysql-1"), 0o700);
    assert_eq!(mode_of("npm/lib"), 0o500);
    mode(&t.new.join("npm/lib"), 0o700);
    let table = fs::metadata(t.new.join("data/mysql-1/shop/orders.ibd")).unwrap();
    assert_eq!(table.modified().unwrap(), time);
    assert!(!t.new.join("data/mysql-1/s").exists());
}

#[test]
fn a_stop_leaves_no_part() {
    let t = Test::new();
    for n in 0..500 {
        write(&t.old.join(format!("builds/a/1-1/{n}")), "x");
    }
    let mut child = t.start();
    drop(child.stdin.take());
    let out = child.wait_with_output().unwrap();
    // The copy can be complete before the companion sees the end.
    if out.status.code() != Some(0) {
        assert_eq!(out.status.code(), Some(3));
        assert!(t.new_is_empty());
    }
    assert!(t.old.join("data/mysql-1/shop/orders.ibd").exists());
}

#[cfg(unix)]
#[test]
fn an_error_leaves_no_part() {
    use std::os::unix::fs::PermissionsExt;
    // SAFETY: a plain syscall. Root can read each file.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let t = Test::new();
    let secret = t.old.join("instances/a.json");
    write(&secret, "x");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o0)).unwrap();
    assert!(t.error().contains("instances/a.json"));
    assert!(t.new_is_empty());
}

#[test]
fn refuses_a_wrong_folder() {
    let mut t = Test::new();
    fs::remove_file(t.new.join(".webstack-move")).unwrap();
    write(&t.new.join("data/a"), "");
    assert!(t.error().contains("does not find the new folder"));
    assert!(t.new.join("data/a").exists());

    t.new = t.old.join("data/new");
    write(&t.new.join(".webstack-move"), "");
    assert!(t.error().contains("in the other one"));

    fs::remove_file(t.old.join("settings.json")).unwrap();
    assert!(t.error().contains("does not find its data folder"));
}
