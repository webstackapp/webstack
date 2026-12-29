//! The public keys that sign the catalog, built into the app.
//!
//! The same keys are in `keys/` of the binaries repository. To replace a
//! key, see docs/signing.md.

use crate::Result;
use crate::verify::TrustedKey;

/// Online key, ID `781C11F5FF367EC5`. The `publish` and `refresh` jobs sign
/// with it.
pub const ONLINE: &str = "U0zFfjb/9REceMCUqKn+Nv7IRG4Ja0FW4iD/hnNFNxBaSwLs6tYCchen";

/// Backup key, ID `A2121FDAF2CDBED6`. Offline. The owner uses it only to
/// replace a lost or leaked online key.
pub const BACKUP: &str = "U0zWvs3y2h8SogDg8FQTKNSf43/yx+Ca2eCQFF6BIWrdkQZxzjPrdI4C";

/// The keys for [`crate::verify::Context::keys`].
pub fn built_in() -> Result<Vec<TrustedKey>> {
    [ONLINE, BACKUP]
        .into_iter()
        .map(TrustedKey::from_base64)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_keys_have_the_published_ids() {
        let keys = built_in().unwrap();
        let ids: Vec<&str> = keys.iter().map(TrustedKey::id).collect();
        assert_eq!(ids, ["781C11F5FF367EC5", "A2121FDAF2CDBED6"]);
    }
}
