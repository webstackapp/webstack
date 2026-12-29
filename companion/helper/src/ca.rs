//! `ca.install` and `ca.remove`: the system CA store and the Firefox policy
//! on Linux.

use crate::proto::{Fault, FaultCode};
use crate::server::failed;
use crate::setup::{remove as remove_file, tool, write};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde_json::{Value, json};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use x509_parser::prelude::{FromDer, Pem, X509Certificate};

/// The CA that the helper installed. The Firefox policy points to it.
const CERT: &str = "/etc/webstack/ca.crt";
const DEBIAN_CERT: &str = "/usr/local/share/ca-certificates/webstack.crt";
const POLICIES: [&str; 2] = [
    "/etc/firefox/policies/policies.json",
    "/etc/firefox-esr/policies/policies.json",
];
const MAX_PEM: usize = 8 * 1024;
/// The helper accepts only a CA with this name (architecture.md 10).
const NAME: &str = "Webstack Local CA";

pub fn install(pem: &str) -> Result<Vec<String>, Fault> {
    // The files get a new PEM text from the checked bytes, so nothing else in
    // the message reaches them.
    let pem = check(pem).map_err(|e| Fault::new(FaultCode::Invalid, e))?;
    // An older CA goes away. For the same CA, this repairs the stores.
    remove_system().map_err(failed)?;
    write(CERT, pem.as_bytes(), 0o644).map_err(failed)?;
    let store = Store::find().map_err(failed)?;
    store.add(&pem).map_err(failed)?;
    for file in POLICIES {
        policy(Path::new(file), true).map_err(failed)?;
    }
    Ok(vec!["system".into(), "firefox-policy".into()])
}

pub fn remove() -> Result<(), Fault> {
    for file in POLICIES {
        policy(Path::new(file), false).map_err(failed)?;
    }
    remove_system().map_err(failed)?;
    remove_file(CERT).map_err(failed)
}

fn remove_system() -> Result<(), String> {
    if !Path::new(CERT).exists() {
        return Ok(());
    }
    Store::find()?.remove()
}

enum Store {
    /// The `trust` tool of p11-kit has a store that it can write: Arch,
    /// Fedora, openSUSE.
    P11Kit,
    /// Debian, Ubuntu.
    Debian(&'static str),
}

impl Store {
    fn find() -> Result<Self, String> {
        let exists = |p: &&str| Path::new(p).exists();
        let anchors = [
            "/etc/ca-certificates/trust-source",
            "/etc/pki/ca-trust/source",
            "/etc/pki/trust",
        ];
        if exists(&TRUST) && anchors.iter().any(exists) {
            return Ok(Store::P11Kit);
        }
        [
            "/usr/sbin/update-ca-certificates",
            "/usr/bin/update-ca-certificates",
        ]
        .into_iter()
        .find(exists)
        .map(Store::Debian)
        .ok_or("this system has no known CA store".into())
    }

    fn add(&self, pem: &str) -> Result<(), String> {
        match self {
            Store::P11Kit => tool(&[TRUST, "anchor", "--store", CERT]),
            Store::Debian(update) => {
                write(DEBIAN_CERT, pem.as_bytes(), 0o644)?;
                tool(&[update])
            }
        }
    }

    fn remove(&self) -> Result<(), String> {
        match self {
            Store::P11Kit => tool(&[TRUST, "anchor", "--remove", CERT]),
            Store::Debian(update) => {
                remove_file(DEBIAN_CERT)?;
                tool(&[update, "--fresh"])
            }
        }
    }
}

const TRUST: &str = "/usr/bin/trust";

/// Checks the certificate and returns it as clean PEM.
fn check(pem: &str) -> Result<String, String> {
    if pem.len() > MAX_PEM {
        return Err("the certificate is too long".into());
    }
    if pem.matches("-----BEGIN").count() != 1 {
        return Err("exactly one certificate is necessary".into());
    }
    let bad = |e: &dyn std::fmt::Display| format!("not a valid certificate: {e}");
    let (block, _) = Pem::read(std::io::Cursor::new(pem)).map_err(|e| bad(&e))?;
    if block.label != "CERTIFICATE" {
        return Err(format!("not a certificate: {}", block.label));
    }
    let (rest, cert) = X509Certificate::from_der(&block.contents).map_err(|e| bad(&e))?;
    if !rest.is_empty() {
        return Err(bad(&"extra bytes"));
    }
    if !cert.is_ca() || cert.subject() != cert.issuer() {
        return Err("the certificate is not a root CA".into());
    }
    let mut names = cert.subject().iter_common_name();
    match (names.next().and_then(|n| n.as_str().ok()), names.next()) {
        (Some(name), None) if name.starts_with(NAME) => {}
        _ => return Err(format!("the name of the CA is not \"{NAME}\"")),
    }
    let text = BASE64_STANDARD.encode(&block.contents);
    let mut out = String::from("-----BEGIN CERTIFICATE-----\n");
    for line in text.as_bytes().chunks(64) {
        out.extend(line.iter().map(|b| *b as char));
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----\n");
    Ok(out)
}

/// Adds or removes the CA in a Firefox policy file. Other policies stay.
fn policy(file: &Path, add: bool) -> Result<(), String> {
    let at = |e: &dyn std::fmt::Display| format!("{}: {e}", file.display());
    let old = match std::fs::read_to_string(file) {
        // Not ours. It can have any form.
        Ok(text) if !add && !text.contains(CERT) => return Ok(()),
        Ok(text) => serde_json::from_str(&text).map_err(|e| at(&e))?,
        Err(e) if e.kind() == ErrorKind::NotFound => json!({}),
        Err(e) => return Err(at(&e)),
    };
    let Some(new) = with_policy(old.clone(), add) else {
        return Err(at(&"unexpected content"));
    };
    if new == old {
        return Ok(());
    }
    let path = file.to_str().ok_or("path")?;
    if new == json!({}) {
        remove_file(path)?;
        // Only if they are empty.
        for folder in file.ancestors().skip(1).take(2).map(PathBuf::from) {
            let _ = std::fs::remove_dir(folder);
        }
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&new).map_err(|e| at(&e))?;
    write(path, format!("{text}\n").as_bytes(), 0o644)
}

/// `policies.Certificates.Install` with or without the CA. `None` if the file
/// has another form.
fn with_policy(mut file: Value, add: bool) -> Option<Value> {
    fn child<'a>(v: &'a mut Value, key: &str, empty: Value) -> Option<&'a mut Value> {
        Some(v.as_object_mut()?.entry(key).or_insert(empty))
    }
    let policies = child(&mut file, "policies", json!({}))?;
    let certificates = child(policies, "Certificates", json!({}))?;
    let install = child(certificates, "Install", json!([]))?.as_array_mut()?;
    install.retain(|v| v != CERT);
    if add {
        install.push(CERT.into());
    }
    // Remove what is empty now, from the inside out.
    for path in ["/policies/Certificates", "/policies", ""] {
        let (parent, key) = match path {
            "/policies/Certificates" => (file.pointer_mut(path)?, "Install"),
            "/policies" => (file.pointer_mut(path)?, "Certificates"),
            _ => (&mut file, "policies"),
        };
        let map = parent.as_object_mut()?;
        let empty = match map.get(key)? {
            Value::Array(a) => a.is_empty(),
            Value::Object(o) => o.is_empty(),
            _ => false,
        };
        if !empty {
            break;
        }
        map.remove(key);
    }
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CA: &str = include_str!("../tests/ca.pem");
    const OTHER_CA: &str = include_str!("../tests/other-ca.pem");
    const LEAF: &str = include_str!("../tests/leaf.pem");

    #[test]
    fn accepts_only_the_ca_of_the_app() {
        assert_eq!(check(CA).unwrap(), CA);
        // Text around the certificate does not reach the store.
        assert_eq!(check(&format!("# note\n{CA}more")).unwrap(), CA);
        for bad in [
            "".into(),
            "x".into(),
            OTHER_CA.into(),
            LEAF.into(),
            format!("{CA}{OTHER_CA}"),
            CA.replace("CERTIFICATE", "PRIVATE KEY"),
            CA.replace("MII", "MIA"),
            format!("{CA}{}", " ".repeat(MAX_PEM)),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn policy_keeps_other_values() {
        let ours = json!({ "policies": { "Certificates": { "Install": [CERT] } } });
        assert_eq!(with_policy(json!({}), true).unwrap(), ours);
        assert_eq!(with_policy(ours.clone(), true).unwrap(), ours);
        assert_eq!(with_policy(ours, false).unwrap(), json!({}));
        assert_eq!(with_policy(json!({}), false).unwrap(), json!({}));

        let admin = json!({ "policies": {
            "DisableTelemetry": true,
            "Certificates": { "ImportEnterpriseRoots": true, "Install": ["/x.pem"] }
        } });
        let with = with_policy(admin.clone(), true).unwrap();
        let list = &with["policies"]["Certificates"]["Install"];
        assert_eq!(list, &json!(["/x.pem", CERT]));
        assert_eq!(with["policies"]["DisableTelemetry"], true);
        assert_eq!(with_policy(with, false).unwrap(), admin);

        for bad in [json!([]), json!({ "policies": [] })] {
            assert!(with_policy(bad, true).is_none());
        }
    }
}
