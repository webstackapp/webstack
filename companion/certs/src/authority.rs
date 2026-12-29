//! The local certificate authority (TLS-1).

use crate::{Result, files, internal};
use rcgen::{
    BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, KeyUsagePurpose,
    PublicKeyData,
};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use webstack_rpc::CaInfo;
use x509_parser::prelude::{FromDer, X509Certificate};

const VALID: Duration = Duration::days(3650);

/// With fewer days left, a certificate is replaced (TLS-12). The CA has the
/// same limit, so a good CA can always sign a certificate that is good.
pub const RENEW: Duration = Duration::days(30);

/// The clocks of two programs can differ, so a certificate starts in the past.
pub const START_EARLY: Duration = Duration::hours(1);

/// The common name starts with this text. The helper checks it.
pub const NAME: &str = "Webstack Local CA";

pub struct Authority {
    pub dir: PathBuf,
    pub cert_path: PathBuf,
    pub pem: String,
    pub der: Vec<u8>,
    pub not_before: OffsetDateTime,
    pub not_after: OffsetDateTime,
    issuer: Issuer<'static, KeyPair>,
}

impl Authority {
    /// The CA of this data folder. It makes a new one if there is none, or if
    /// the files are damaged or too old. The flag says that the CA is new.
    pub fn ensure(data: &Path) -> Result<(Self, bool)> {
        if let Some(ca) = Self::load(data)? {
            return Ok((ca, false));
        }
        let dir = data.join("ca");
        files::private_dir(&dir)?;
        let (pem, key) = generate(&common_name())?;
        // The key first: a certificate without its key does not count.
        files::write(&key_path(data), key.as_bytes())?;
        files::write(&cert_path(data), pem.as_bytes())?;
        match Self::load(data)? {
            Some(ca) => Ok((ca, true)),
            None => Err(internal("read the new CA", "the files are not valid")),
        }
    }

    /// `None` if there is no CA that can sign.
    pub fn load(data: &Path) -> Result<Option<Self>> {
        let Some(pem) = files::read(&cert_path(data))? else {
            return Ok(None);
        };
        let Some(key) = files::read(&key_path(data))? else {
            return Ok(None);
        };
        Ok(Self::parse(data, pem, key))
    }

    fn parse(data: &Path, pem: Vec<u8>, key: Vec<u8>) -> Option<Self> {
        let pem = String::from_utf8(pem).ok()?;
        let key = KeyPair::from_pem(std::str::from_utf8(&key).ok()?).ok()?;
        let der = der(&pem)?;
        let (_, cert) = X509Certificate::from_der(&der).ok()?;
        let validity = cert.validity();
        let (not_before, not_after) = (
            validity.not_before.to_datetime(),
            validity.not_after.to_datetime(),
        );
        if !cert.is_ca()
            || cert.public_key().subject_public_key.data != key.der_bytes()
            || not_after < OffsetDateTime::now_utc() + RENEW
        {
            return None;
        }
        let issuer = Issuer::from_ca_cert_pem(&pem, key).ok()?;
        Some(Self {
            dir: data.join("ca"),
            cert_path: cert_path(data),
            pem,
            not_before,
            not_after,
            issuer,
            der,
        })
    }

    pub fn issuer(&self) -> &Issuer<'static, KeyPair> {
        &self.issuer
    }

    /// The certificate has a valid signature of this CA.
    pub fn signed(&self, cert: &X509Certificate) -> bool {
        X509Certificate::from_der(&self.der)
            .is_ok_and(|(_, ca)| cert.verify_signature(Some(ca.public_key())).is_ok())
    }

    pub fn info(&self, created: bool) -> CaInfo {
        CaInfo {
            cert_path: files::text(&self.cert_path),
            fingerprint: hex::encode(Sha256::digest(&self.der)),
            not_before: rfc3339(self.not_before),
            not_after: rfc3339(self.not_after),
            created,
        }
    }
}

fn cert_path(data: &Path) -> PathBuf {
    data.join("ca").join("root.pem")
}

fn key_path(data: &Path) -> PathBuf {
    data.join("ca").join("root-key.pem")
}

/// Deletes the private key of the CA. A store that still trusts the CA is then
/// no risk, because nobody can sign with it. The next `ensure` makes a
/// new CA.
pub fn delete_key(data: &Path) -> std::io::Result<()> {
    use std::io::ErrorKind::NotFound;
    // Not through a link to a different folder.
    match std::fs::symlink_metadata(data.join("ca")) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(std::io::Error::other("the folder of the CA is a link")),
        Err(e) if e.kind() == NotFound => return Ok(()),
        Err(e) => return Err(e),
    }
    let key = key_path(data);
    // `files::write` leaves the second one after a crash.
    for path in [key.with_extension("pem.tmp"), key] {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

fn generate(name: &str) -> Result<(String, String)> {
    let run = || {
        let key = KeyPair::generate()?;
        let mut p = CertificateParams::default();
        p.distinguished_name = rcgen::DistinguishedName::new();
        p.distinguished_name.push(DnType::OrganizationName, NAME);
        p.distinguished_name.push(DnType::CommonName, name);
        p.not_before = OffsetDateTime::now_utc() - START_EARLY;
        p.not_after = p.not_before + VALID;
        // It signs only certificates of servers, no other CA.
        p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        p.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let cert = p.self_signed(&key)?;
        Ok::<_, rcgen::Error>((cert.pem(), key.serialize_pem()))
    };
    run().map_err(|e| internal("make the CA", e))
}

/// The user and the computer are in the name, because a person can import the
/// CA on another device (TLS-5). X.509 allows 64 characters.
fn common_name() -> String {
    let var = |names: [&str; 2]| names.iter().find_map(|n| std::env::var(n).ok());
    let user = var(["USER", "USERNAME"]).unwrap_or_else(|| "user".into());
    let host = host_name().unwrap_or_else(|| "localhost".into());
    format!("{NAME} {user}@{host}")
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect()
}

#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is valid for the given length. The last byte stays 0.
    let r = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len() - 1) };
    let name = std::ffi::CStr::from_bytes_until_nul(&buf).ok()?;
    let name = name.to_string_lossy();
    (r == 0 && !name.is_empty()).then(|| name.into_owned())
}

#[cfg(windows)]
fn host_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

/// The first certificate of a PEM text.
pub fn der(pem: &str) -> Option<Vec<u8>> {
    all_der(pem.as_bytes()).into_iter().next()
}

/// All certificates of a PEM text. Other text and damaged parts are ignored.
pub fn all_der(pem: &[u8]) -> Vec<Vec<u8>> {
    x509_parser::pem::Pem::iter_from_buffer(pem)
        .filter_map(std::result::Result::ok)
        .filter(|p| p.label == "CERTIFICATE" || p.label == "TRUSTED CERTIFICATE")
        .map(|p| p.contents)
        .collect()
}

pub fn rfc3339(t: OffsetDateTime) -> String {
    t.replace_nanosecond(0)
        .unwrap_or(t)
        .format(&Rfc3339)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// AWS-LC can end the process with CPU timing as its random source. The
    /// switch is in `.cargo/config.toml`.
    #[test]
    fn uses_the_random_source_of_the_system() {
        assert!(aws_lc_rs::try_fips_cpu_jitter_entropy().is_err());
    }

    #[test]
    fn keeps_the_ca() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Authority::load(dir.path()).unwrap().is_none());
        let (a, created) = Authority::ensure(dir.path()).unwrap();
        assert!(created);
        let (b, created) = Authority::ensure(dir.path()).unwrap();
        assert!(!created);
        assert_eq!(a.der, b.der);
        let days = (a.not_after - OffsetDateTime::now_utc()).whole_days();
        assert!((3640..=3650).contains(&days), "{days}");

        let (_, cert) = X509Certificate::from_der(&a.der).unwrap();
        let cn = cert.subject().iter_common_name().next().unwrap();
        assert!(cn.as_str().unwrap().starts_with("Webstack Local CA "));
        let bc = cert.basic_constraints().unwrap().unwrap().value;
        assert!(bc.ca && bc.path_len_constraint == Some(0));
        assert_eq!(cert.subject(), cert.issuer());
    }

    #[test]
    fn replaces_damaged_files() {
        let dir = tempfile::tempdir().unwrap();
        let (a, _) = Authority::ensure(dir.path()).unwrap();
        // The key of another CA.
        let other = KeyPair::generate().unwrap().serialize_pem();
        std::fs::write(key_path(dir.path()), other).unwrap();
        let (b, created) = Authority::ensure(dir.path()).unwrap();
        assert!(created);
        assert_ne!(a.der, b.der);
        std::fs::write(cert_path(dir.path()), "no certificate").unwrap();
        assert!(Authority::ensure(dir.path()).unwrap().1);
    }

    #[test]
    fn makes_a_new_ca_without_the_key() {
        let dir = tempfile::tempdir().unwrap();
        delete_key(dir.path()).unwrap();
        let (a, _) = Authority::ensure(dir.path()).unwrap();
        let tmp = dir.path().join("ca/root-key.pem.tmp");
        std::fs::write(&tmp, "x").unwrap();
        delete_key(dir.path()).unwrap();
        assert!(!key_path(dir.path()).exists() && !tmp.exists());
        assert!(cert_path(dir.path()).exists());
        let (b, created) = Authority::ensure(dir.path()).unwrap();
        assert!(created);
        assert_ne!(a.der, b.der);
    }

    #[cfg(unix)]
    #[test]
    fn deletes_no_key_behind_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let [data, other] = ["data", "other"].map(|n| dir.path().join(n));
        Authority::ensure(&other).unwrap();
        std::fs::create_dir(&data).unwrap();
        std::os::unix::fs::symlink(other.join("ca"), data.join("ca")).unwrap();
        assert!(delete_key(&data).is_err());
        assert!(key_path(&other).exists());
    }

    #[cfg(unix)]
    #[test]
    fn only_the_user_reads_the_key() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        Authority::ensure(dir.path()).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir.path().join("ca")), 0o700);
        assert_eq!(mode(&key_path(dir.path())), 0o600);
    }

    #[cfg(windows)]
    #[test]
    fn only_the_user_reads_the_key() {
        let dir = tempfile::tempdir().unwrap();
        Authority::ensure(dir.path()).unwrap();
        let out = std::process::Command::new("icacls")
            .arg(key_path(dir.path()))
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        // One entry for the user and one for the system.
        assert_eq!(text.matches(":(I)(F)").count(), 2, "{text}");
        assert_eq!(text.matches(":(").count(), 2, "{text}");
    }
}
