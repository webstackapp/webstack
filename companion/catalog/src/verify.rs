//! Catalog checks, in the order of catalog.md 2.

use crate::model::{Catalog, SCHEMA};
use crate::{Error, Result};
use minisign_verify::{PublicKey, Signature};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// A public key that the app trusts (online or backup key, B.4).
pub struct TrustedKey {
    key: PublicKey,
    id: String,
}

impl TrustedKey {
    /// `b64` is the second line of a minisign `.pub` file.
    pub fn from_base64(b64: &str) -> Result<Self> {
        let b64 = b64.trim();
        let key = PublicKey::from_base64(b64)
            .map_err(|e| Error::BadCatalog(format!("public key: {e}")))?;
        let id = key_id_from_base64(b64)
            .ok_or_else(|| Error::BadCatalog("public key: no key ID".into()))?;
        Ok(Self { key, id })
    }

    /// Key ID as minisign prints it: 16 upper-case hex digits.
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// The result of a catalog that passed all checks.
#[derive(Debug)]
pub struct Checked {
    pub catalog: Catalog,
    /// Key ID of the key that signed the catalog.
    pub key_id: String,
    /// `expires` is in the past. Installed builds still work; new downloads
    /// need the user to confirm (catalog.md 2 step 5).
    pub expired: bool,
    /// The stored revoked list plus the catalog's `revoked_keys`.
    /// The caller stores it.
    pub revoked: Vec<String>,
}

/// What the app knows before the check.
pub struct Context<'a> {
    pub keys: &'a [TrustedKey],
    /// Stored revoked key IDs (hex).
    pub revoked: &'a [String],
    /// `sequence` of the cached catalog, if there is one.
    pub cached_sequence: Option<u64>,
    /// Platform of this app, for example `darwin-arm64`.
    pub platform: &'a str,
    pub now: OffsetDateTime,
}

/// Runs the checks of catalog.md 2 on the catalog bytes and the `.minisig2` text.
pub fn check(json: &[u8], signature: &str, ctx: &Context) -> Result<Checked> {
    // 1. Signature from a trusted key that is not revoked.
    let sig = Signature::decode(signature).map_err(|e| Error::BadSignature(e.to_string()))?;
    let signer = ctx
        .keys
        .iter()
        .find(|k| k.key.verify(json, &sig, false).is_ok())
        .ok_or_else(|| Error::BadSignature("no trusted key verifies it".into()))?;
    if ctx
        .revoked
        .iter()
        .any(|r| r.eq_ignore_ascii_case(&signer.id))
    {
        return Err(Error::RevokedKey(signer.id.clone()));
    }

    let mut catalog: Catalog =
        serde_json::from_slice(json).map_err(|e| Error::BadCatalog(e.to_string()))?;

    catalog.drop_unknown();

    // 2. Schema.
    if catalog.schema > SCHEMA {
        return Err(Error::SchemaTooNew(catalog.schema));
    }
    if catalog.schema < 1 {
        return Err(Error::BadCatalog(format!("schema {}", catalog.schema)));
    }
    // 3. Platform.
    if catalog.platform != ctx.platform {
        return Err(Error::WrongPlatform {
            expected: ctx.platform.into(),
            found: catalog.platform.clone(),
        });
    }
    // 4. Sequence (no replay of an old catalog).
    if let Some(cached) = ctx.cached_sequence
        && catalog.sequence < cached
    {
        return Err(Error::OldSequence {
            cached,
            found: catalog.sequence,
        });
    }
    // 5. Expiry: a warning, not an error.
    let expires = OffsetDateTime::parse(&catalog.expires, &Rfc3339)
        .map_err(|e| Error::BadCatalog(format!("expires: {e}")))?;
    let expired = expires <= ctx.now;

    let mut revoked: Vec<String> = ctx.revoked.to_vec();
    for k in &catalog.revoked_keys {
        let k = k.to_ascii_uppercase();
        if !revoked.iter().any(|r| r.eq_ignore_ascii_case(&k)) {
            revoked.push(k);
        }
    }
    Ok(Checked {
        key_id: signer.id.clone(),
        catalog,
        expired,
        revoked,
    })
}

/// Platform name of this build of the app.
pub fn current_platform() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "linux-x64"
    } else {
        "unsupported"
    }
}

/// minisign key ID: bytes 2..10 of the decoded key, printed as a
/// little-endian u64 in upper-case hex.
fn key_id_from_base64(b64: &str) -> Option<String> {
    let bin = base64_decode(b64)?;
    let id: [u8; 8] = bin.get(2..10)?.try_into().ok()?;
    Some(format!("{:016X}", u64::from_le_bytes(id)))
}

fn base64_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    }
    let s = s.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    for chunk in s.chunks(4) {
        let mut acc = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            acc |= val(c)? << (18 - 6 * i);
        }
        let bytes = acc.to_be_bytes();
        out.extend_from_slice(&bytes[1..chunk.len()]);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64() {
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode("aGk").unwrap(), b"hi");
        assert!(base64_decode("a$==").is_none());
    }

    #[test]
    fn platform_known() {
        assert_ne!(current_platform(), "");
    }
}
