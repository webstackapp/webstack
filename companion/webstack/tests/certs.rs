//! Certificates and trust stores, through `webstack supervise`.
//!
//! The tests use their own home folder. The parts that need `openssl` or the
//! NSS `certutil` are skipped where these tools are missing.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use tempfile::TempDir;

struct Companion {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    /// Also the home folder. It goes away with this value.
    dir: TempDir,
}

impl Companion {
    fn start() -> Self {
        Self::with(|cmd, dir| {
            cmd.env("HOME", dir);
        })
    }

    fn with(change: impl Fn(&mut Command, &Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_webstack"));
        cmd.args(["supervise", "--data"])
            .arg(dir.path().join("data"))
            .env_remove("XDG_DATA_HOME")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        change(&mut cmd, dir.path());
        let mut child = cmd.spawn().unwrap();
        Self {
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            child,
            dir,
        }
    }

    fn send(&mut self, method: &str, params: Value) -> Value {
        let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        writeln!(self.stdin, "{msg}").unwrap();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let v = self.send(method, params);
        assert!(v.get("error").is_none(), "{method}: {v}");
        v["result"].clone()
    }

    /// The state of one store.
    #[cfg(unix)]
    fn state(&mut self, store: &str) -> String {
        let all = self.call("trust.status", json!({}));
        let stores = all["stores"].as_array().unwrap();
        let one = stores.iter().find(|s| s["store"] == store);
        one.unwrap()["state"].as_str().unwrap().to_owned()
    }
}

impl Drop for Companion {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn has(tool: &str) -> bool {
    let ran = Command::new(tool).arg("version").output().is_ok();
    if !ran {
        eprintln!("skipped: {tool} is not installed");
    }
    ran
}

#[test]
fn issues_a_certificate_that_openssl_accepts() {
    let mut c = Companion::start();
    let ca = c.call("ca.ensure", json!({}));
    assert_eq!(ca["created"], true);
    assert_eq!(c.call("ca.ensure", json!({}))["created"], false);

    let want = json!({ "name": "shop", "hostnames": ["shop.test", "www.shop.test"] });
    let cert = c.call("cert.issue", want.clone());
    assert_eq!(cert["issued"], true);
    assert_eq!(c.call("cert.issue", want)["issued"], false);
    let path = Path::new(cert["cert_path"].as_str().unwrap());
    assert_eq!(path, c.dir.path().join("data/certs/shop/cert.pem"));
    let bad = c.send(
        "cert.issue",
        json!({ "name": "../x", "hostnames": ["a.test"] }),
    );
    assert_eq!(bad["error"]["data"]["code"], "INVALID_PARAMS");

    if !has("openssl") {
        return;
    }
    let mut verify = Command::new("openssl");
    verify.args(["verify", "-x509_strict", "-purpose", "sslserver"]);
    // The LibreSSL of macOS cannot check the hostname.
    let version = Command::new("openssl").arg("version").output().unwrap();
    if !version.stdout.starts_with(b"LibreSSL") {
        verify.args(["-verify_hostname", "www.shop.test"]);
    }
    let out = verify
        .arg("-CAfile")
        .args([ca["cert_path"].as_str(), cert["cert_path"].as_str()].map(Option::unwrap))
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
}

/// A new installation after an uninstallation that deleted the key.
#[test]
fn makes_a_new_ca_after_an_uninstallation() {
    let mut c = Companion::start();
    let data = c.dir.path().join("data");
    let want = json!({ "name": "shop", "hostnames": ["shop.test"] });
    let old = c.call("ca.ensure", json!({}));
    c.call("cert.issue", want.clone());
    #[cfg(target_os = "linux")]
    let nss = has("certutil");
    #[cfg(target_os = "linux")]
    if nss {
        c.call("trust.install", json!({ "store": "nss-chrome" }));
        assert_eq!(c.state("nss-chrome"), "trusted");
    }

    webstack_certs::delete_key(&data).unwrap();
    assert!(c.call("trust.status", json!({}))["ca"].is_null());
    // The certificate of the old CA is still there, and gets a new one.
    assert_eq!(c.call("cert.issue", want)["issued"], true);
    let new = c.call("ca.ensure", json!({}));
    assert_eq!(new["created"], false);
    assert_ne!(new["fingerprint"], old["fingerprint"]);

    // The browser trusts only the old CA. Then the new one replaces it.
    #[cfg(target_os = "linux")]
    if nss {
        assert_eq!(c.state("nss-chrome"), "not-trusted");
        c.call("trust.install", json!({ "store": "nss-chrome" }));
        assert_eq!(c.state("nss-chrome"), "trusted");
    }
}

#[test]
fn trust_needs_a_ca_only_to_remove() {
    let mut c = Companion::start();
    let all = c.call("trust.status", json!({}));
    let stores = all["stores"].as_array().unwrap();
    assert!(!stores.is_empty() && all["ca"].is_null());
    assert!(stores.iter().all(|s| s["state"] == "not-trusted"), "{all}");
    // The root store of Windows is the real one of this user, and the call would change it.
    if stores[0]["earlier"] == true {
        return;
    }
    let store = stores[0]["store"].clone();
    let r = c.send("trust.remove", json!({ "store": store }));
    assert_eq!(r["error"]["data"]["code"], "NOT_FOUND", "{r}");
}

#[cfg(unix)]
fn certutil(db: &Path, args: &[&str]) {
    let db = format!("sql:{}", db.display());
    let mut cmd = Command::new("certutil");
    let out = cmd.args(["-d", &db]).args(args).output().unwrap();
    assert!(out.status.success(), "{out:?}");
}

#[cfg(unix)]
#[test]
fn trusts_in_firefox_profiles() {
    if !has("certutil") {
        return;
    }
    let mut c = Companion::start();
    let root = c.dir.path().join(if cfg!(target_os = "macos") {
        "Library/Application Support/Firefox"
    } else {
        ".mozilla/firefox"
    });
    let profile = |name: &str| {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        certutil(&dir, &["-N", "--empty-password"]);
        dir
    };
    c.call("ca.ensure", json!({}));
    assert_eq!(c.state("firefox-profiles"), "unavailable");

    let a = profile("a.default");
    profile("b.work");
    std::fs::create_dir(root.join("c.never-used")).unwrap();
    let ini =
        "[Profile0]\nPath=a.default\n[Profile1]\nPath=b.work\n[Profile2]\nPath=c.never-used\n";
    std::fs::write(root.join("profiles.ini"), ini).unwrap();
    assert_eq!(c.state("firefox-profiles"), "not-trusted");

    let change = json!({ "store": "firefox-profiles" });
    for _ in 0..2 {
        let r = c.call("trust.install", change.clone());
        assert_eq!(r["state"], "trusted", "{r}");
    }
    // The user turned the trust off in one profile.
    certutil(&a, &["-M", "-t", ",,", "-n", "Webstack Local CA"]);
    assert_eq!(c.state("firefox-profiles"), "not-trusted");
    // A new CA replaces the old one.
    std::fs::remove_dir_all(c.dir.path().join("data/ca")).unwrap();
    c.call("ca.ensure", json!({}));
    assert_eq!(c.state("firefox-profiles"), "not-trusted");
    assert_eq!(c.call("trust.install", change.clone())["state"], "trusted");
    assert_eq!(c.call("trust.remove", change)["state"], "not-trusted");
}

#[cfg(unix)]
#[test]
fn says_that_a_store_needs_certutil() {
    let mut c = Companion::with(|cmd, dir| {
        cmd.env("HOME", dir).env("PATH", dir);
    });
    c.call("ca.ensure", json!({}));
    assert_eq!(c.state("firefox-profiles"), "unavailable");
    let root = c.dir.path().join(if cfg!(target_os = "macos") {
        "Library/Application Support/Firefox"
    } else {
        ".mozilla/firefox"
    });
    std::fs::create_dir_all(root.join("a")).unwrap();
    std::fs::write(root.join("a/cert9.db"), "").unwrap();
    std::fs::write(root.join("profiles.ini"), "[Profile0]\nPath=a\n").unwrap();
    assert_eq!(c.state("firefox-profiles"), "needs-certutil");
    #[cfg(target_os = "linux")]
    assert_eq!(c.state("nss-chrome"), "needs-certutil");
}

#[cfg(target_os = "linux")]
#[test]
fn trusts_in_a_new_chrome_database() {
    if !has("certutil") {
        return;
    }
    let mut c = Companion::start();
    let change = json!({ "store": "nss-chrome" });
    c.call("ca.ensure", json!({}));
    assert_eq!(c.state("nss-chrome"), "not-trusted");
    assert_eq!(c.call("trust.install", change.clone())["state"], "trusted");
    let db = c.dir.path().join(".local/share/pki/nssdb/cert9.db");
    assert!(db.is_file());
    assert_eq!(c.call("trust.remove", change)["state"], "not-trusted");
}

/// Needs a person at the computer:
/// `cargo test -p webstack --test certs -- --ignored`
#[cfg(target_os = "macos")]
#[test]
#[ignore = "changes the login keychain and shows password dialogs"]
fn trusts_in_the_keychain() {
    let mut c = Companion::with(|_, _| ());
    let change = json!({ "store": "keychain" });
    c.call("ca.ensure", json!({}));
    assert_eq!(c.state("keychain"), "not-trusted");
    assert_eq!(c.call("trust.install", change.clone())["state"], "trusted");

    // The system itself accepts a certificate of the CA.
    let cert = c.call(
        "cert.issue",
        json!({ "name": "shop", "hostnames": ["shop.test"] }),
    );
    let out = Command::new("security")
        .args(["verify-cert", "-p", "ssl", "-s", "shop.test", "-L", "-c"])
        .arg(cert["cert_path"].as_str().unwrap())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");

    assert_eq!(c.call("trust.remove", change)["state"], "not-trusted");
}
