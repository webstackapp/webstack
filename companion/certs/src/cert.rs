//! Certificates of projects (TLS-11, TLS-12).

use crate::authority::{self, Authority, RENEW, START_EARLY, rfc3339};
use crate::{Result, files, internal};
use rcgen::{
    CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, PublicKeyData,
};
use std::collections::BTreeSet;
use std::path::Path;
use time::{Duration, OffsetDateTime};
use webstack_rpc::{CertIssue, CertIssued, ErrorCode, RpcError};
use x509_parser::extensions::GeneralName;
use x509_parser::prelude::{FromDer, X509Certificate};

/// Browsers refuse certificates that are valid for more than 398 days.
const VALID: Duration = Duration::days(397);

/// Makes `certs/<name>/cert.pem` and `key.pem`, if the current ones are not good.
pub fn issue(ca: &Authority, data: &Path, p: &CertIssue) -> Result<CertIssued> {
    check(p)?;
    let dir = data.join("certs").join(&p.name);
    let (cert_path, key_path) = (dir.join("cert.pem"), dir.join("key.pem"));
    let result = |not_after, issued| CertIssued {
        cert_path: files::text(&cert_path),
        key_path: files::text(&key_path),
        not_after: rfc3339(not_after),
        issued,
    };
    if !p.force
        && let (Some(cert), Some(key)) = (files::read(&cert_path)?, files::read(&key_path)?)
        && let Some(not_after) = current(ca, &cert, &key, &p.hostnames)
    {
        return Ok(result(not_after, false));
    }
    let new = generate(ca, &p.hostnames).map_err(|e| internal("make the certificate", e))?;
    files::private_dir(&dir)?;
    files::write_all(&[
        (&key_path, new.key.as_bytes()),
        (&cert_path, new.cert.as_bytes()),
    ])?;
    Ok(result(new.not_after, true))
}

/// The name becomes a folder, so it must not be a path.
fn check(p: &CertIssue) -> Result<()> {
    let label = |s: &str| {
        (1..=63).contains(&s.len())
            && !s.starts_with('-')
            && !s.ends_with('-')
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let host = |h: &String| h.len() <= 253 && h.split('.').all(label);
    let wrong = if !label(&p.name) {
        format!("\"{}\" is not a valid name", p.name)
    } else if p.hostnames.is_empty() {
        "a certificate needs a hostname".into()
    } else if let Some(h) = p.hostnames.iter().find(|h| !host(h)) {
        format!("\"{h}\" is not a valid hostname")
    } else {
        return Ok(());
    };
    Err(RpcError::new(ErrorCode::InvalidParams, wrong, None))
}

/// The end date of a certificate that is still good, or `None`.
fn current(
    ca: &Authority,
    cert: &[u8],
    key: &[u8],
    hostnames: &[String],
) -> Option<OffsetDateTime> {
    let der = authority::der(std::str::from_utf8(cert).ok()?)?;
    let (_, cert) = X509Certificate::from_der(&der).ok()?;
    let key = KeyPair::from_pem(std::str::from_utf8(key).ok()?).ok()?;
    let names = &cert.subject_alternative_name().ok()??.value.general_names;
    let has: BTreeSet<&str> = names
        .iter()
        .filter_map(|n| match n {
            GeneralName::DNSName(d) => Some(*d),
            _ => None,
        })
        .collect();
    let wants: BTreeSet<&str> = hostnames.iter().map(String::as_str).collect();
    let now = OffsetDateTime::now_utc();
    let not_after = cert.validity().not_after.to_datetime();
    let good = has == wants
        && cert.validity().not_before.to_datetime() <= now
        && not_after >= now + RENEW
        && cert.public_key().subject_public_key.data == key.der_bytes()
        && ca.signed(&cert);
    good.then_some(not_after)
}

struct New {
    cert: String,
    key: String,
    not_after: OffsetDateTime,
}

fn generate(ca: &Authority, hostnames: &[String]) -> std::result::Result<New, rcgen::Error> {
    let key = KeyPair::generate()?;
    let mut p = CertificateParams::new(hostnames)?;
    p.distinguished_name = rcgen::DistinguishedName::new();
    p.distinguished_name
        .push(DnType::OrganizationName, "Webstack");
    // Browsers read only the list of names. A common name has 64 characters
    // at most.
    if let Some(h) = hostnames.first().filter(|h| h.len() <= 64) {
        p.distinguished_name.push(DnType::CommonName, h.as_str());
    }
    p.not_before = (OffsetDateTime::now_utc() - START_EARLY).max(ca.not_before);
    p.not_after = (p.not_before + VALID).min(ca.not_after);
    p.use_authority_key_identifier_extension = true;
    p.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    p.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let cert = p.signed_by(&key, ca.issuer())?;
    Ok(New {
        cert: cert.pem(),
        key: key.serialize_pem(),
        not_after: p.not_after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Authority) {
        let dir = tempfile::tempdir().unwrap();
        let ca = Authority::ensure(dir.path()).unwrap().0;
        (dir, ca)
    }

    fn want(hostnames: &[&str]) -> CertIssue {
        CertIssue {
            name: "shop".into(),
            hostnames: hostnames.iter().map(|h| h.to_string()).collect(),
            force: false,
        }
    }

    #[test]
    fn issues_only_when_needed() {
        let (dir, ca) = setup();
        let go = |p: &CertIssue| issue(&ca, dir.path(), p).unwrap().issued;
        let mut p = want(&["shop.test", "www.shop.test"]);
        assert!(go(&p));
        assert!(!go(&p));
        // The order of the names is not important.
        p.hostnames.reverse();
        assert!(!go(&p));
        p.hostnames.pop();
        assert!(go(&p));
        assert!(!go(&p));
        p.force = true;
        assert!(go(&p));
        p.force = false;
        let key = KeyPair::generate().unwrap().serialize_pem();
        std::fs::write(dir.path().join("certs/shop/key.pem"), key).unwrap();
        assert!(go(&p));
        // Another CA.
        std::fs::remove_dir_all(dir.path().join("ca")).unwrap();
        let ca = Authority::ensure(dir.path()).unwrap().0;
        assert!(issue(&ca, dir.path(), &p).unwrap().issued);
    }

    #[test]
    fn renews_before_the_end() {
        let (_dir, ca) = setup();
        let hosts = want(&["shop.test"]).hostnames;
        let with_days = |days| {
            let key = KeyPair::generate().unwrap();
            let mut p = CertificateParams::new(hosts.clone()).unwrap();
            p.not_before = OffsetDateTime::now_utc() - Duration::days(300);
            p.not_after = OffsetDateTime::now_utc() + Duration::days(days);
            let cert = p.signed_by(&key, ca.issuer()).unwrap().pem();
            current(&ca, cert.as_bytes(), key.serialize_pem().as_bytes(), &hosts)
        };
        assert!(with_days(31).is_some());
        assert!(with_days(29).is_none());
    }

    #[test]
    fn content() {
        let (dir, ca) = setup();
        let r = issue(&ca, dir.path(), &want(&["shop.test", "api.shop.test"])).unwrap();
        let pem = std::fs::read_to_string(r.cert_path).unwrap();
        let der = authority::der(&pem).unwrap();
        let (_, c) = X509Certificate::from_der(&der).unwrap();
        assert!(!c.is_ca());
        let v = c.validity();
        let valid = v.not_after.to_datetime() - v.not_before.to_datetime();
        assert_eq!(valid.whole_days(), 397);
        assert!(c.extended_key_usage().unwrap().unwrap().value.server_auth);
        assert_eq!(rfc3339(v.not_after.to_datetime()), r.not_after);
    }

    #[test]
    fn refuses_bad_names() {
        let (dir, ca) = setup();
        for name in ["", "..", "a/b", "a\\b", "-a", "A"] {
            let p = CertIssue {
                name: name.into(),
                ..want(&["shop.test"])
            };
            assert!(issue(&ca, dir.path(), &p).is_err(), "{name}");
        }
        for host in ["", "*.test", "a..test", "a b", "é.test", "Shop.test"] {
            assert!(issue(&ca, dir.path(), &want(&[host])).is_err(), "{host}");
        }
        assert!(issue(&ca, dir.path(), &want(&[])).is_err());
    }
}
