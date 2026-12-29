//! Signs test catalogs for the tests of the app.
//!
//! `sign_test_catalog <key file> <catalog.json>` writes
//! `<catalog.json>.minisig2` and prints the public key. It makes a new key if
//! the key file does not exist. The app never trusts this key: only a debug
//! build of the companion reads `WEBSTACK_TEST_CATALOG_KEY`.

use minisign::{KeyAlgorithm, KeyPair, PublicKey, SecretKeyBox};
use std::error::Error;
use std::fs::{self, File};
use std::path::Path;

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [key_file, catalog] = args.as_slice() else {
        return Err("usage: sign_test_catalog <key file> <catalog.json>".into());
    };
    if !Path::new(key_file).exists() {
        let pair = KeyPair::generate_unencrypted_keypair(KeyAlgorithm::SlhDsa)?;
        fs::write(key_file, pair.sk.to_box(None)?.into_string())?;
    }
    let secret =
        SecretKeyBox::from_string(&fs::read_to_string(key_file)?)?.into_unencrypted_secret_key()?;
    let public = PublicKey::from_secret_key(&secret)?;
    let signature = minisign::sign(Some(&public), &secret, File::open(catalog)?, None, None)?;
    fs::write(format!("{catalog}.minisig2"), signature.into_string())?;
    println!("{}", public.to_base64());
    Ok(())
}
