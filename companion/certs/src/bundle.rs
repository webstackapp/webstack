//! The CA bundle for PHP: the public roots and the local CA (TLS-21).

use crate::authority::{Authority, all_der};
use crate::{Result, files};
use std::path::{Path, PathBuf};

/// The bundles of the system. The first one that exists is used.
pub const SYSTEM: [&str; 3] = [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
];

/// Writes `ca/php-ca.pem`. `None` if there are no public roots.
pub fn write(ca: &Authority, base: Option<&Path>) -> Result<Option<PathBuf>> {
    let roots = match base {
        Some(b) => files::read(b)?,
        None => system()?.map(|(_, roots)| roots),
    };
    let Some(mut out) = roots.filter(|r| !all_der(r).is_empty()) else {
        return Ok(None);
    };
    if !all_der(&out).contains(&ca.der) {
        out.extend_from_slice(b"\n# Webstack Local CA\n");
        out.extend_from_slice(ca.pem.as_bytes());
    }
    let path = ca.dir.join("php-ca.pem");
    if files::read(&path)?.as_ref() != Some(&out) {
        files::write(&path, &out)?;
    }
    Ok(Some(path))
}

/// The bundle of the system and its content.
pub fn system() -> Result<Option<(&'static str, Vec<u8>)>> {
    for path in SYSTEM {
        if let Some(b) = files::read(Path::new(path))? {
            return Ok(Some((path, b)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_the_local_ca_once() {
        let (dir, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let ca = Authority::ensure(dir.path()).unwrap().0;
        let public = Authority::ensure(other.path()).unwrap().0;
        let base = dir.path().join("roots.pem");
        std::fs::write(&base, format!("# roots\n{}", public.pem.trim_end())).unwrap();
        let path = write(&ca, Some(&base)).unwrap().unwrap();
        let made = std::fs::read(&path).unwrap();
        assert_eq!(all_der(&made), [public.der, ca.der.clone()]);
        // The system bundle can have the local CA already.
        let again = write(&ca, Some(&path)).unwrap().unwrap();
        assert_eq!(std::fs::read(again).unwrap(), made);
    }

    #[test]
    fn needs_public_roots() {
        let dir = tempfile::tempdir().unwrap();
        let ca = Authority::ensure(dir.path()).unwrap().0;
        let base = dir.path().join("roots.pem");
        assert_eq!(write(&ca, Some(&base)).unwrap(), None);
        std::fs::write(&base, "").unwrap();
        assert_eq!(write(&ca, Some(&base)).unwrap(), None);
    }
}
