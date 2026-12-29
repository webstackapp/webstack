//! The data folder that the user selected.

use serde_json::json;
use std::path::Path;
use std::process::{Command, Output};

/// Runs the companion as a user whose home folder is `home`.
fn run(home: &Path, args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_webstack"));
    for name in ["WEBSTACK_DATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] {
        command.env_remove(name);
    }
    command.env("HOME", home).env("APPDATA", profiles(home));
    command.args(args).output().unwrap()
}

/// The folder where Electron makes the folder of an app.
fn profiles(home: &Path) -> std::path::PathBuf {
    home.join(match std::env::consts::OS {
        "macos" => "Library/Application Support",
        "windows" => "AppData/Roaming",
        _ => ".config",
    })
}

fn select(home: &Path, data: &Path) {
    let profile = profiles(home).join("Webstack");
    std::fs::create_dir_all(&profile).unwrap();
    let text = json!({ "schema": 1, "path": data }).to_string();
    std::fs::write(profile.join("data-folder.json"), text).unwrap();
}

#[test]
fn finds_the_selected_folder() {
    let home = tempfile::tempdir().unwrap();
    let folder = || String::from_utf8(run(home.path(), &["data-folder"]).stdout).unwrap();
    assert!(folder().to_lowercase().ends_with("webstack"));
    let data = home.path().join("my data");
    select(home.path(), &data);
    assert_eq!(folder(), data.to_str().unwrap());
}

/// As root, the command looks at all users of the computer.
#[cfg(target_os = "linux")]
#[test]
fn deletes_the_key_of_the_ca_in_each_folder() {
    // SAFETY: a plain syscall.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let selected = home.path().join("my data");
    let keys = [&home.path().join(".local/share/webstack"), &selected].map(|data| {
        std::fs::create_dir_all(data.join("ca")).unwrap();
        let key = data.join("ca/root-key.pem");
        std::fs::write(&key, "key").unwrap();
        key
    });
    select(home.path(), &selected);
    assert!(run(home.path(), &["clean-up"]).status.success());
    assert!(keys.iter().all(|key| !key.exists()));
    // For example, its disk is not connected.
    std::fs::remove_dir_all(&selected).unwrap();
    let out = run(home.path(), &["clean-up"]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("does not exist"));
}
