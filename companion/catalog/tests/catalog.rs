//! End-to-end tests against a local test catalog: keys made at test time,
//! archives made at test time, a small HTTP server on 127.0.0.1.

use minisign::{KeyAlgorithm, KeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
#[cfg(unix)]
use std::io::Read;
use std::io::{BufRead, BufReader, Cursor, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime};
use time::OffsetDateTime;
use webstack_catalog::cache::{Cache, Source};
use webstack_catalog::download::Downloader;
use webstack_catalog::install::{self, Paths};
use webstack_catalog::model::{Artifact, Catalog, Item, Sysdep};
use webstack_catalog::unpack::Part;
use webstack_catalog::verify::{self, Context, TrustedKey};
use webstack_catalog::{Error, sysdep, unpack};
use webstack_rpc::TaskPhase;

// ------------------------------------------------------------ keys

struct Keys {
    online: KeyPair,
    backup: KeyPair,
    stranger: KeyPair,
}

fn keys() -> &'static Keys {
    static K: OnceLock<Keys> = OnceLock::new();
    K.get_or_init(|| Keys {
        online: KeyPair::generate_unencrypted_keypair(KeyAlgorithm::SlhDsa).unwrap(),
        backup: KeyPair::generate_unencrypted_keypair(KeyAlgorithm::SlhDsa).unwrap(),
        stranger: KeyPair::generate_unencrypted_keypair(KeyAlgorithm::SlhDsa).unwrap(),
    })
}

fn sign(kp: &KeyPair, data: &[u8]) -> String {
    minisign::sign(
        Some(&kp.pk),
        &kp.sk,
        Cursor::new(data),
        Some("test catalog"),
        None,
    )
    .unwrap()
    .into_string()
}

fn trusted() -> Vec<TrustedKey> {
    let k = keys();
    vec![
        TrustedKey::from_base64(&k.online.pk.to_base64()).unwrap(),
        TrustedKey::from_base64(&k.backup.pk.to_base64()).unwrap(),
    ]
}

fn ctx<'a>(keys: &'a [TrustedKey], revoked: &'a [String], cached: Option<u64>) -> Context<'a> {
    Context {
        keys,
        revoked,
        cached_sequence: cached,
        platform: "linux-x64",
        now: OffsetDateTime::now_utc(),
    }
}

fn catalog_json(extra: Value) -> Vec<u8> {
    let mut c = json!({
        "schema": 1, "platform": "linux-x64", "sequence": 10,
        "generated": "2026-12-01T00:00:00Z", "expires": "2099-01-01T00:00:00Z",
        "packages": []
    });
    for (k, v) in extra.as_object().unwrap() {
        c[k] = v.clone();
    }
    serde_json::to_vec(&c).unwrap()
}

// ------------------------------------------------------------ checks (catalog.md 2)

#[test]
fn good_catalog_passes() {
    let k = trusted();
    let json = catalog_json(json!({ "revoked_keys": ["00000000000000AA"] }));
    let sig = sign(&keys().online, &json);
    let c = verify::check(&json, &sig, &ctx(&k, &[], Some(10))).unwrap();
    assert_eq!(c.catalog.sequence, 10);
    assert_eq!(c.key_id, k[0].id());
    assert!(!c.expired);
    assert_eq!(c.revoked, vec!["00000000000000AA".to_string()]);
    // The backup key is accepted too.
    let sig = sign(&keys().backup, &json);
    assert_eq!(
        verify::check(&json, &sig, &ctx(&k, &[], None))
            .unwrap()
            .key_id,
        k[1].id()
    );
}

#[test]
fn signature_failures() {
    let k = trusted();
    let json = catalog_json(json!({}));
    let sig = sign(&keys().stranger, &json);
    assert!(matches!(
        verify::check(&json, &sig, &ctx(&k, &[], None)),
        Err(Error::BadSignature(_))
    ));

    let sig = sign(&keys().online, &json);
    let mut changed = json.clone();
    changed[20] ^= 1;
    assert!(matches!(
        verify::check(&changed, &sig, &ctx(&k, &[], None)),
        Err(Error::BadSignature(_))
    ));

    let revoked = vec![k[0].id().to_ascii_lowercase()];
    assert!(matches!(
        verify::check(&json, &sig, &ctx(&k, &revoked, None)),
        Err(Error::RevokedKey(_))
    ));
}

#[test]
fn field_checks() {
    let k = trusted();
    let check = |extra: Value, cached: Option<u64>| {
        let json = catalog_json(extra);
        let sig = sign(&keys().online, &json);
        verify::check(&json, &sig, &ctx(&k, &[], cached))
    };
    assert!(matches!(
        check(json!({ "schema": 2 }), None),
        Err(Error::SchemaTooNew(2))
    ));
    assert!(matches!(
        check(json!({ "platform": "windows-x64" }), None),
        Err(Error::WrongPlatform { .. })
    ));
    assert!(matches!(
        check(json!({}), Some(11)),
        Err(Error::OldSequence {
            cached: 11,
            found: 10
        })
    ));
    let c = check(json!({ "expires": "2020-01-01T00:00:00Z" }), None).unwrap();
    assert!(c.expired);
}

// ------------------------------------------------------------ HTTP server

#[derive(Clone, Default)]
struct Server {
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    ranges: Arc<AtomicUsize>,
    port: u16,
}

impl Server {
    fn start() -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let s = Server {
            port: listener.local_addr().unwrap().port(),
            ..Default::default()
        };
        let srv = s.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let srv = srv.clone();
                thread::spawn(move || srv.serve(stream));
            }
        });
        s
    }

    fn put(&self, name: &str, data: Vec<u8>) -> String {
        self.files.lock().unwrap().insert(format!("/{name}"), data);
        format!("http://127.0.0.1:{}/{name}", self.port)
    }

    fn serve(&self, mut stream: std::net::TcpStream) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
        let mut range_from = None;
        loop {
            let mut h = String::new();
            if reader.read_line(&mut h).unwrap() == 0 || h == "\r\n" {
                break;
            }
            if let Some(v) = h.to_ascii_lowercase().strip_prefix("range: bytes=") {
                range_from = v.trim().trim_end_matches('-').parse::<usize>().ok();
            }
        }
        let body = self.files.lock().unwrap().get(&path).cloned();
        let resp = match (body, range_from) {
            (None, _) => {
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
            }
            (Some(b), Some(from)) => {
                self.ranges.fetch_add(1, Ordering::SeqCst);
                let part = &b[from..];
                let mut r = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nConnection: close\r\n\r\n",
                    part.len(), from, b.len() - 1, b.len()
                )
                .into_bytes();
                r.extend_from_slice(part);
                r
            }
            (Some(b), None) => {
                let mut r = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    b.len()
                )
                .into_bytes();
                r.extend_from_slice(&b);
                r
            }
        };
        let _ = stream.write_all(&resp);
    }
}

// ------------------------------------------------------------ archives

const PH: &str = "/home/conda/feedstock_root/build_artifacts/pkg_1765_placehold_placehold_placehold_placehold_placehold_placehold";

enum E<'a> {
    Dir(&'a str),
    File(&'a str, &'a [u8], u32),
    Link(&'a str, &'a str),
    Hard(&'a str, &'a str),
}

fn tar_bytes(entries: &[E]) -> Vec<u8> {
    let mut b = tar::Builder::new(Vec::new());
    for e in entries {
        let mut h = tar::Header::new_gnu();
        match e {
            E::Dir(p) => {
                h.set_entry_type(tar::EntryType::Directory);
                h.set_mode(0o755);
                h.set_size(0);
                b.append_data(&mut h, p, std::io::empty()).unwrap();
            }
            E::File(p, data, mode) => {
                h.set_mode(*mode);
                h.set_size(data.len() as u64);
                b.append_data(&mut h, p, *data).unwrap();
            }
            E::Link(p, t) | E::Hard(p, t) => {
                h.set_entry_type(if matches!(e, E::Link(..)) {
                    tar::EntryType::Symlink
                } else {
                    tar::EntryType::Link
                });
                h.set_size(0);
                h.set_mode(0o777);
                b.append_link(&mut h, p, t).unwrap();
            }
        }
    }
    b.into_inner().unwrap()
}

fn sample_tar() -> Vec<u8> {
    let mut bin = b"\x7fELF\0".to_vec();
    bin.extend_from_slice(PH.as_bytes());
    bin.extend_from_slice(b"/lib\0end");
    let text = format!("prefix={PH}\nlibdir={PH}/lib\n");
    tar_bytes(&[
        E::Dir("pkg-1.0/"),
        E::Dir("pkg-1.0/bin/"),
        E::File("pkg-1.0/bin/tool", b"#!/bin/sh\necho hi\n", 0o755),
        E::File("pkg-1.0/bin/pkg-config", text.as_bytes(), 0o644),
        E::File("pkg-1.0/lib/libx.so", &bin, 0o644),
        E::Link("pkg-1.0/opt/tool", "../bin/tool"),
    ])
}

fn compress(fmt: &str, tar: &[u8]) -> Vec<u8> {
    match fmt {
        "tar.zst" => zstd::encode_all(tar, 3).unwrap(),
        "tar.gz" => {
            let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            e.write_all(tar).unwrap();
            e.finish().unwrap()
        }
        "tar.xz" => {
            let mut e = liblzma::write::XzEncoder::new(Vec::new(), 6);
            e.write_all(tar).unwrap();
            e.finish().unwrap()
        }
        _ => unreachable!(),
    }
}

fn zip_bytes() -> Vec<u8> {
    use zip::write::SimpleFileOptions;
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let o = SimpleFileOptions::default().unix_permissions(0o755);
    w.add_directory("php-8.4/", o).unwrap();
    w.start_file("php-8.4/php.exe", o).unwrap();
    w.write_all(b"MZ fake exe").unwrap();
    w.start_file("php-8.4/ext/php_redis.dll", SimpleFileOptions::default())
        .unwrap();
    w.write_all(b"dll").unwrap();
    w.finish().unwrap().into_inner()
}

fn sha(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn artifact(url: &str, data: &[u8], format: &str, relocate: Value) -> Value {
    json!({ "role": "main", "url": url, "size": data.len(), "sha256": sha(data),
            "format": format, "strip": 1, "target": ".", "relocate": relocate })
}

/// A catalog with one build: `pkg` 1.0.0-1.
fn one_build(arts: Vec<Value>) -> Catalog {
    serde_json::from_value(one_build_json(arts)).unwrap()
}

fn one_build_json(arts: Vec<Value>) -> Value {
    let packages = json!([{
        "id": "pkg", "kind": "service", "name": "Pkg",
        "lines": [{ "line": "1", "status": "active", "builds": [{
            "version": "1.0.0", "revision": 1, "artifacts": arts,
            "layout": { "server": "bin/tool" }, "extensions": [{ "name": "intl", "type": "builtin" }]
        }] }]
    }]);
    serde_json::from_slice(&catalog_json(json!({ "packages": packages }))).unwrap()
}

fn item(c: &Catalog) -> Item<'_> {
    c.find("pkg", "1.0.0", 1).unwrap()
}

#[cfg(unix)]
fn relocate_list() -> Value {
    json!([
        { "path": "bin/pkg-config", "mode": "text", "placeholder": PH },
        { "path": "lib/libx.so", "mode": "binary", "placeholder": PH }
    ])
}

fn noop(_: TaskPhase, _: u64, _: u64) {}

// ------------------------------------------------------------ install

/// The full path: signed catalog from the local server, then install.
/// Unix only: the sample archive has a symlink (macOS layout).
#[cfg(unix)]
#[test]
fn install_from_local_catalog() {
    let srv = Server::start();
    let data = compress("tar.zst", &sample_tar());
    let url = srv.put("pkg-1.0.0-1-linux-x64.tar.zst", data.clone());
    let mut art = artifact(&url, &data, "tar.zst", relocate_list());
    art["unpacked_size"] = json!(500);
    let cat = serde_json::to_vec(&one_build_json(vec![art])).unwrap();
    let cat_url = srv.put("catalog-linux-x64.json", cat.clone());
    let sig_url = srv.put(
        "catalog-linux-x64.json.minisig2",
        sign(&keys().online, &cat).into_bytes(),
    );

    // Fetch the catalog and the signature like the app does.
    let get = |u: &str| {
        let mut body = Vec::new();
        ureq::Agent::config_builder()
            .proxy(None)
            .build()
            .new_agent()
            .get(u)
            .call()
            .unwrap()
            .into_body()
            .as_reader()
            .read_to_end(&mut body)
            .unwrap();
        body
    };
    let k = trusted();
    let checked = verify::check(
        &get(&cat_url),
        &String::from_utf8(get(&sig_url)).unwrap(),
        &ctx(&k, &[], None),
    )
    .unwrap();
    let catalog: Catalog = checked.catalog;
    let b = item(&catalog);

    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::new(tmp.path());
    let dl = Downloader::for_local_tests();
    let cancel = AtomicBool::new(false);
    let dir = install::install(&dl, &paths, b, &cancel, &mut noop).unwrap();

    assert_eq!(dir, tmp.path().join("builds/pkg/1.0.0-1"));
    assert_eq!(
        std::fs::read(dir.join("bin/tool")).unwrap(),
        b"#!/bin/sh\necho hi\n"
    );
    let prefix = dir.to_str().unwrap();
    let text = std::fs::read_to_string(dir.join("bin/pkg-config")).unwrap();
    assert_eq!(text, format!("prefix={prefix}\nlibdir={prefix}/lib\n"));
    let bin = std::fs::read(dir.join("lib/libx.so")).unwrap();
    assert_eq!(bin.len(), 5 + PH.len() + 4 + 4);
    assert!(bin[5..].starts_with(format!("{prefix}/lib\0").as_bytes()));
    assert!(bin.ends_with(b"\0end"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.join("bin/tool"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0o111
        );
        assert_eq!(
            std::fs::metadata(dir.join("bin/pkg-config"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
        assert_eq!(
            std::fs::read_link(dir.join("opt/tool")).unwrap(),
            Path::new("../bin/tool")
        );
    }
    // The core reads this file (architecture.md 5.4).
    let record: Value =
        serde_json::from_slice(&std::fs::read(dir.join("build.json")).unwrap()).unwrap();
    assert_eq!(record["package"], "pkg");
    assert_eq!(record["name"], "Pkg");
    assert_eq!(record["kind"], "service");
    assert_eq!(record["line"], "1");
    assert_eq!(record["version"], "1.0.0");
    assert_eq!(record["revision"], 1);
    assert_eq!(record["artifacts"], json!([sha(&data)]));
    assert_eq!(record["layout"]["server"], "bin/tool");
    assert_eq!(record["extensions"][0]["name"], "intl");
    assert!(record["size"].as_u64().unwrap() > 300);
    assert_eq!(record["relocated"]["prefix"], prefix);
    // A copy at a different path.
    let other = tmp.path().join("a longer path/builds/pkg/1.0.0-1");
    for file in ["build.json", "bin/pkg-config", "lib/libx.so"] {
        let to = other.join(file);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::copy(dir.join(file), to).unwrap();
    }
    install::moved(&other).unwrap();
    let new = other.to_str().unwrap();
    let text = std::fs::read_to_string(other.join("bin/pkg-config")).unwrap();
    assert_eq!(text, format!("prefix={new}\nlibdir={new}/lib\n"));
    let moved = std::fs::read(other.join("lib/libx.so")).unwrap();
    assert_eq!(moved.len(), bin.len());
    assert!(moved[5..].starts_with(format!("{new}/lib\0").as_bytes()));
    assert!(moved.ends_with(b"\0end"));
    // The archive is not needed any more.
    assert_eq!(std::fs::read_dir(&paths.downloads).unwrap().count(), 0);
    // A second install does nothing.
    assert_eq!(
        install::install(&dl, &paths, b, &cancel, &mut noop).unwrap(),
        dir
    );
}

/// Removes the first folder, as most archives need.
const ONE: Part = Part {
    strip: 1,
    exclude: &[],
};

#[cfg(unix)]
#[test]
fn every_format_unpacks() {
    for fmt in ["tar.zst", "tar.gz", "tar.xz"] {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("a");
        std::fs::write(&f, compress(fmt, &sample_tar())).unwrap();
        let format = serde_json::from_value(json!(fmt)).unwrap();
        unpack::unpack(&f, format, &tmp.path().join("out"), "sub", ONE, &mut |_| {
            Ok(())
        })
        .unwrap();
        assert!(tmp.path().join("out/sub/bin/tool").is_file(), "{fmt}");
    }
}

#[test]
fn zip_unpacks() {
    let tmp = tempfile::tempdir().unwrap();
    let f = tmp.path().join("a.zip");
    std::fs::write(&f, zip_bytes()).unwrap();
    unpack::unpack(
        &f,
        webstack_catalog::model::Format::Zip,
        &tmp.path().join("out"),
        ".",
        ONE,
        &mut |_| Ok(()),
    )
    .unwrap();
    assert_eq!(
        std::fs::read(tmp.path().join("out/php.exe")).unwrap(),
        b"MZ fake exe"
    );
    assert!(tmp.path().join("out/ext/php_redis.dll").is_file());
}

/// Each format leaves out the same files.
#[test]
fn excluded_files_do_not_unpack() {
    use webstack_catalog::model::Format;
    let tmp = tempfile::tempdir().unwrap();
    let exclude = ["ext".to_string(), "bin".to_string()];
    let part = Part {
        strip: 1,
        exclude: &exclude,
    };
    let tar = compress(
        "tar.zst",
        &tar_bytes(&[E::File("p/a", b"1", 0o644), E::File("p/bin/b", b"1", 0o644)]),
    );
    for (name, format, data) in [
        ("tar", Format::TarZst, tar),
        ("zip", Format::Zip, zip_bytes()),
    ] {
        let (f, out) = (tmp.path().join("f"), tmp.path().join(name));
        std::fs::write(&f, data).unwrap();
        let mut bytes = 0;
        unpack::unpack(&f, format, &out, ".", part, &mut |n| {
            bytes += n;
            Ok(())
        })
        .unwrap();
        let names: Vec<_> = std::fs::read_dir(&out).unwrap().collect();
        assert_eq!(names.len(), 1, "{names:?}");
        assert!(bytes > 0);
    }
}

/// Composer is one file.
#[test]
fn one_file_unpacks() {
    use webstack_catalog::model::Format;
    let tmp = tempfile::tempdir().unwrap();
    let f = tmp.path().join("download");
    std::fs::write(&f, b"<?php").unwrap();
    let out = tmp.path().join("out");
    let unpack = |target| {
        unpack::unpack(&f, Format::File, &out, target, Part::default(), &mut |_| {
            Ok(())
        })
    };
    unpack("bin/tool.phar").unwrap();
    assert_eq!(std::fs::read(out.join("bin/tool.phar")).unwrap(), b"<?php");
    for bad in [".", "../tool.phar", "/tool.phar"] {
        assert!(unpack(bad).is_err(), "{bad}");
    }
}

/// A newer catalog can have a format that this app does not know.
#[test]
fn a_build_with_an_unknown_format_is_not_in_the_catalog() {
    let mut json = one_build_json(vec![artifact("", b"", "zip", json!([]))]);
    let builds = &mut json["packages"][0]["lines"][0]["builds"];
    let mut new = builds[0].clone();
    new["version"] = json!("1.1.0");
    new["artifacts"][0]["format"] = json!("tar.new");
    builds.as_array_mut().unwrap().insert(0, new);
    let cat = serde_json::to_vec(&json).unwrap();
    let k = trusted();
    let sig = sign(&keys().online, &cat);
    let catalog = verify::check(&cat, &sig, &ctx(&k, &[], None))
        .unwrap()
        .catalog;
    let versions: Vec<_> = catalog.packages[0].lines[0]
        .builds
        .iter()
        .map(|b| &b.version)
        .collect();
    assert_eq!(versions, ["1.0.0"]);
}

/// Install from a zip, as on Windows (official PHP zip).
#[test]
fn install_zip() {
    let srv = Server::start();
    let data = zip_bytes();
    let url = srv.put("php.zip", data.clone());
    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::new(tmp.path());
    let b = one_build(vec![artifact(&url, &data, "zip", json!([]))]);
    let dir = install::install(
        &Downloader::for_local_tests(),
        &paths,
        item(&b),
        &AtomicBool::new(false),
        &mut noop,
    )
    .unwrap();
    assert!(dir.join("php.exe").is_file());
    assert!(dir.join("build.json").is_file());
}

/// pnpm 12 has hard links for equal files.
#[test]
fn a_hard_link_becomes_a_copy() {
    let t = tar_bytes(&[E::File("p/a/x", b"same", 0o755), E::Hard("p/b/y", "p/a/x")]);
    let tmp = tempfile::tempdir().unwrap();
    let f = tmp.path().join("a");
    std::fs::write(&f, zstd::encode_all(&t[..], 1).unwrap()).unwrap();
    let out = tmp.path().join("out");
    let format = webstack_catalog::model::Format::TarZst;
    unpack::unpack(&f, format, &out, ".", ONE, &mut |_| Ok(())).unwrap();
    assert_eq!(std::fs::read(out.join("b/y")).unwrap(), b"same");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let [x, y] = ["a/x", "b/y"].map(|p| std::fs::metadata(out.join(p)).unwrap());
        assert_ne!(x.ino(), y.ino());
        assert_eq!(y.mode() & 0o777, 0o755);
    }
}

#[test]
fn bad_archives_are_refused() {
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "absolute symlink",
            tar_bytes(&[E::Link("p/x", "/etc/passwd")]),
        ),
        (
            "escaping symlink",
            tar_bytes(&[E::Link("p/a/x", "../../../etc")]),
        ),
        (
            "hard link to a file outside",
            tar_bytes(&[E::Hard("p/b", "/etc/passwd")]),
        ),
        (
            "hard link with dots",
            tar_bytes(&[E::File("p/a", b"1", 0o644), E::Hard("p/b", "p/x/../a")]),
        ),
        (
            "hard link to a later file",
            tar_bytes(&[E::Hard("p/b", "p/a"), E::File("p/a", b"1", 0o644)]),
        ),
        ("hard link to itself", {
            tar_bytes(&[E::File("p/a", b"1", 0o644), E::Hard("p/a", "p/a")])
        }),
        #[cfg(unix)]
        (
            "hard link to a symlink",
            tar_bytes(&[
                E::File("p/a", b"1", 0o644),
                E::Link("p/a", "c"),
                E::Hard("p/b", "p/a"),
            ]),
        ),
    ];
    for (name, t) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("a");
        std::fs::write(&f, zstd::encode_all(&t[..], 1).unwrap()).unwrap();
        let r = unpack::unpack(
            &f,
            webstack_catalog::model::Format::TarZst,
            &tmp.path().join("out"),
            ".",
            ONE,
            &mut |_| Ok(()),
        );
        assert!(matches!(r, Err(Error::BadArchive(_))), "{name}: {r:?}");
    }
    // `..` in a path: the tar builder refuses to write it, so patch the name.
    let mut t = tar_bytes(&[E::File("p/xx/evil", b"1", 0o644)]);
    let pos = t.windows(7).position(|w| w == b"p/xx/ev").unwrap();
    t[pos + 2..pos + 4].copy_from_slice(b"..");
    let mut h = tar::Header::from_byte_slice(&t[..512]).clone();
    h.set_cksum();
    t[..512].copy_from_slice(h.as_bytes());
    let tmp = tempfile::tempdir().unwrap();
    let f = tmp.path().join("a");
    std::fs::write(&f, zstd::encode_all(&t[..], 1).unwrap()).unwrap();
    let r = unpack::unpack(
        &f,
        webstack_catalog::model::Format::TarZst,
        &tmp.path().join("out"),
        ".",
        ONE,
        &mut |_| Ok(()),
    );
    assert!(matches!(r, Err(Error::BadArchive(_))), "dotdot: {r:?}");
}

#[test]
fn hash_mismatch_leaves_nothing() {
    let srv = Server::start();
    let data = compress("tar.zst", &sample_tar());
    let url = srv.put("x.tar.zst", data.clone());
    let mut art = artifact(&url, &data, "tar.zst", json!([]));
    art["sha256"] = json!(sha(b"something else"));
    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::new(tmp.path());
    let r = install::install(
        &Downloader::for_local_tests(),
        &paths,
        item(&one_build(vec![art])),
        &AtomicBool::new(false),
        &mut noop,
    );
    assert!(matches!(r, Err(Error::HashMismatch(_))), "{r:?}");
    assert_eq!(std::fs::read_dir(&paths.downloads).unwrap().count(), 0);
    assert!(!paths.builds.join("pkg").exists());
}

#[test]
fn bad_archive_cleans_temp_folder() {
    let srv = Server::start();
    let data = zstd::encode_all(&tar_bytes(&[E::Link("p/x", "/etc")])[..], 1).unwrap();
    let url = srv.put("bad.tar.zst", data.clone());
    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::new(tmp.path());
    let b = one_build(vec![artifact(&url, &data, "tar.zst", json!([]))]);
    let r = install::install(
        &Downloader::for_local_tests(),
        &paths,
        item(&b),
        &AtomicBool::new(false),
        &mut noop,
    );
    assert!(matches!(r, Err(Error::BadArchive(_))));
    assert_eq!(
        std::fs::read_dir(paths.builds.join("pkg")).unwrap().count(),
        0
    );
}

#[test]
fn resume_and_mirror() {
    let srv = Server::start();
    let data = compress("tar.zst", &sample_tar());
    let good = srv.put("m/x.tar.zst", data.clone());
    let mut art = artifact(
        &format!("http://127.0.0.1:{}/missing", srv.port),
        &data,
        "tar.zst",
        json!([]),
    );
    art["mirrors"] = json!([good]);
    let art: Artifact = serde_json::from_value(art).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    // Half a file from an earlier, stopped download.
    std::fs::write(
        tmp.path().join(format!("{}.part", art.sha256)),
        &data[..data.len() / 2],
    )
    .unwrap();
    let path = Downloader::for_local_tests()
        .fetch(&art, tmp.path(), &AtomicBool::new(false), &mut |_, _| {})
        .unwrap();
    assert_eq!(std::fs::read(path).unwrap(), data);
    assert_eq!(srv.ranges.load(Ordering::SeqCst), 1);
}

#[test]
fn https_only_in_production() {
    let data = b"x".to_vec();
    let art: Artifact =
        serde_json::from_value(artifact("http://127.0.0.1:9/x", &data, "zip", json!([]))).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let r = Downloader::new().fetch(&art, tmp.path(), &AtomicBool::new(false), &mut |_, _| {});
    assert!(matches!(r, Err(Error::Download(m)) if m.contains("not an HTTPS URL")));
}

#[test]
fn clean_removes_what_a_stop_left() {
    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::new(tmp.path());
    let php = paths.builds.join("php");
    // A stop just before the rename: complete, but with the temporary name.
    for dir in [".tmp-8.3.1-1-99", "8.3.1-1"] {
        std::fs::create_dir_all(php.join(dir)).unwrap();
        std::fs::write(php.join(dir).join("build.json"), "{}").unwrap();
    }
    std::fs::create_dir_all(php.join("8.3.0-1")).unwrap();
    std::fs::create_dir_all(&paths.downloads).unwrap();
    for (name, days) in [("old.part", 8), ("new.part", 1)] {
        let f = std::fs::File::create(paths.downloads.join(name)).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(days * 24 * 3600))
            .unwrap();
    }
    install::clean(&paths);
    let names = |dir: &Path| -> Vec<_> {
        let list = std::fs::read_dir(dir).unwrap();
        list.map(|e| e.unwrap().file_name()).collect()
    };
    assert_eq!(names(&php), ["8.3.1-1"]);
    assert_eq!(names(&paths.downloads), ["new.part"]);
}

/// `cancel` works while the server sends nothing, and keeps the `.part` file.
#[test]
fn cancel_stops_a_slow_download() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/x", listener.local_addr().unwrap());
    thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nstart")
            .unwrap();
        thread::sleep(Duration::from_secs(60));
    });
    let mut art: Artifact = serde_json::from_value(artifact(&url, b"", "zip", json!([]))).unwrap();
    art.size = 100;
    let tmp = tempfile::tempdir().unwrap();
    let part = tmp.path().join(format!("{}.part", art.sha256));
    let cancel = AtomicBool::new(false);
    thread::scope(|s| {
        s.spawn(|| {
            while std::fs::metadata(&part).map_or(0, |m| m.len()) < 5 {
                thread::sleep(Duration::from_millis(10));
            }
            cancel.store(true, Ordering::Relaxed);
        });
        let r = Downloader::for_local_tests().fetch(&art, tmp.path(), &cancel, &mut |_, _| {});
        assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    });
    assert_eq!(std::fs::read(&part).unwrap(), b"start");
}

/// The cache (UPD-3) and its protection against a replay.
#[test]
fn cache() {
    let srv = Server::start();
    let source = Source {
        url: format!("http://127.0.0.1:{}", srv.port),
        keys: trusted(),
        platform: "linux-x64",
    };
    let publish = |extra: Value| {
        let json = catalog_json(extra);
        let sig = sign(&keys().online, &json).into_bytes();
        srv.put("catalog-linux-x64.json", json);
        srv.put("catalog-linux-x64.json.minisig2", sig);
    };
    let tmp = tempfile::tempdir().unwrap();
    let cache = Cache {
        source: &source,
        dir: tmp.path().join("catalog"),
    };
    let dl = Downloader::for_local_tests();
    assert!(cache.load().unwrap().is_none());
    assert!(matches!(cache.refresh(&dl), Err(Error::Download(_))));

    publish(json!({}));
    assert_eq!(cache.refresh(&dl).unwrap().checked.catalog.sequence, 10);
    let loaded = cache.load().unwrap().unwrap();
    assert_eq!(loaded.checked.catalog.sequence, 10);
    assert!(loaded.fetched.is_some());

    // Also a damaged cache does not let an old catalog in.
    publish(json!({ "sequence": 9 }));
    std::fs::write(cache.dir.join("catalog-linux-x64.json"), "{}").unwrap();
    assert!(matches!(cache.load(), Err(Error::BadSignature(_))));
    assert!(matches!(
        cache.refresh(&dl),
        Err(Error::OldSequence { cached: 10, .. })
    ));

    // The backup key revokes the online key. The app does not forget it.
    let json = catalog_json(json!({ "sequence": 11, "revoked_keys": [trusted()[0].id()] }));
    srv.put(
        "catalog-linux-x64.json.minisig2",
        sign(&keys().backup, &json).into_bytes(),
    );
    srv.put("catalog-linux-x64.json", json);
    cache.refresh(&dl).unwrap();
    publish(json!({ "sequence": 12 }));
    assert!(matches!(cache.refresh(&dl), Err(Error::RevokedKey(_))));
    assert_eq!(cache.load().unwrap().unwrap().checked.catalog.sequence, 11);
}

// ------------------------------------------------------------ system dependencies

fn vc_runtime(url: &str) -> Sysdep {
    serde_json::from_value(json!({
        "id": "vcredist-x64", "name": "Visual C++",
        "check": {
            "files": ["%SystemRoot%\\System32\\vcruntime140.dll", "%SystemRoot%\\System32\\msvcp140.dll"],
            "min_file_version": "14.44"
        },
        "install": {
            "url": url,
            "verify": { "authenticode_subject": "Microsoft Corporation" },
            "args": ["/install", "/quiet", "/norestart"]
        }
    }))
    .unwrap()
}

/// Installs from `url`. Returns the result, the phases and the last total.
fn install_sysdep(dl: &Downloader, url: &str) -> (Result<(), Error>, Vec<TaskPhase>, u64) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = Paths::new(tmp.path()).sysdep("vcredist-x64").unwrap();
    let (mut phases, mut last) = (Vec::new(), 0);
    let cancel = AtomicBool::new(false);
    let result = sysdep::install(dl, &vc_runtime(url), &dir, &cancel, &mut |p, _, total| {
        if phases.last() != Some(&p) {
            phases.push(p);
        }
        last = total;
    });
    assert!(!dir.exists(), "the installer stays");
    (result, phases, last)
}

/// The app never runs a file that has no signature of the vendor.
#[test]
fn unsigned_installer_is_refused() {
    let server = Server::start();
    let url = server.put("setup.exe", vec![7; 300_000]);
    let dl = Downloader::for_local_tests();
    let (result, phases, total) = install_sysdep(&dl, &url);
    #[cfg(windows)]
    assert!(matches!(result, Err(Error::BadInstaller(_))), "{result:?}");
    #[cfg(not(windows))]
    assert!(matches!(result, Err(Error::NotSupported(_))), "{result:?}");
    assert_eq!(phases, [TaskPhase::Download, TaskPhase::Verify]);
    assert_eq!(total, 300_000);
}

/// The real installer. It changes the system, and a normal Windows shows a
/// UAC prompt, so it runs only in CI. The CI account needs admin rights with
/// no prompt.
#[cfg(windows)]
#[test]
fn vc_runtime_installs() {
    if std::env::var("CI").as_deref() != Ok("true") {
        return;
    }
    let url = "https://aka.ms/vc14/vc_redist.x64.exe";
    let (result, phases, _) = install_sysdep(&Downloader::new(), url);
    result.unwrap();
    assert_eq!(phases.last(), Some(&TaskPhase::Install));
    let version = sysdep::version(&vc_runtime(url)).unwrap().unwrap();
    assert!(version.starts_with("14."), "{version}");
}
