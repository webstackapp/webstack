//! The login keychain of the user. A change shows a password dialog,
//! and needs no admin rights.

use super::{State, run};
use crate::authority::{Authority, NAME};
use crate::{Result, files, internal};
use sha1::{Digest, Sha1};
use std::path::PathBuf;
use std::process::Command;
use webstack_rpc::{ErrorCode, RpcError, TrustState};

fn security() -> Command {
    Command::new("/usr/bin/security")
}

/// macOS shows and accepts the SHA-1 of a certificate as its name.
fn sha1(ca: &Authority) -> String {
    hex::encode_upper(Sha1::digest(&ca.der))
}

/// The default keychain can be another one, so the path is fixed.
fn keychain() -> Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .ok_or_else(|| internal("find the login keychain", "the home folder is not known"))?;
    Ok(PathBuf::from(home).join("Library/Keychains/login.keychain-db"))
}

/// The certificate and its trust settings are in two places. Both must be there.
pub fn state(ca: &Authority) -> Result<State> {
    let state = if in_keychain(ca)? && has_settings(ca)? {
        TrustState::Trusted
    } else {
        TrustState::NotTrusted
    };
    Ok((state, None))
}

fn in_keychain(ca: &Authority) -> Result<bool> {
    let keychain = keychain()?;
    // It fails when it finds nothing.
    Ok(run(security()
        .args(["find-certificate", "-a", "-Z", "-c", NAME])
        .arg(&keychain))
    .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).contains(&sha1(ca))))
}

fn has_settings(ca: &Authority) -> Result<bool> {
    // The export writes only to a file. This folder is private.
    let file = ca.dir.join("trust-settings.plist");
    // It fails when the user has no trust settings at all.
    if run(security().arg("trust-settings-export").arg(&file)).is_err() {
        return Ok(false);
    }
    let text = files::read(&file)?.unwrap_or_default();
    std::fs::remove_file(&file).map_err(|e| internal("remove a temporary file", e))?;
    Ok(String::from_utf8_lossy(&text).contains(&format!("<key>{}</key>", sha1(ca))))
}

pub fn install(ca: &Authority) -> Result<()> {
    let keychain = keychain()?;
    let added = run(security()
        .args(["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k"])
        .arg(keychain)
        .arg(&ca.cert_path));
    // macOS adds the certificate before it shows the dialog. After "Cancel",
    // the certificate must not stay there. The first error is the useful one.
    if added.is_err() && has_settings(ca).is_ok_and(|yes| !yes) {
        let _ = delete(ca);
    }
    added.map(drop).map_err(cancelled)
}

pub fn remove(ca: &Authority) -> Result<()> {
    if has_settings(ca)? {
        run(security().arg("remove-trusted-cert").arg(&ca.cert_path)).map_err(cancelled)?;
    }
    delete(ca)
}

/// Deletes the certificate, but not its trust settings.
fn delete(ca: &Authority) -> Result<()> {
    if in_keychain(ca)? {
        run(security()
            .args(["delete-certificate", "-Z", &sha1(ca)])
            .arg(keychain()?))
        .map_err(cancelled)?;
    }
    Ok(())
}

fn cancelled(e: RpcError) -> RpcError {
    match &e.data.detail {
        Some(d) if d.to_lowercase().contains("cancel") => RpcError::new(
            ErrorCode::Cancelled,
            "the user cancelled the password dialog",
            e.data.detail,
        ),
        _ => e,
    }
}
