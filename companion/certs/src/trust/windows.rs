//! The root store of the user. A change shows a dialog, and needs no
//! admin rights. Edge and Chrome use this store.
//!
//! The dialog belongs to this process and has no owner window. Windows does
//! not let a process without a window put it in front, so the app would hide
//! it. [`dialog::in_front`] corrects this.

use super::{State, dialog};
use crate::Result;
use crate::authority::Authority;
use std::io;
use std::ptr::{null, null_mut};
use webstack_rpc::{ErrorCode, RpcError, TrustState};
use windows_sys::Win32::Foundation::{CRYPT_E_NOT_FOUND, ERROR_CANCELLED};
use windows_sys::Win32::Security::Cryptography::{
    CERT_CONTEXT, CERT_FIND_EXISTING, CERT_NAME_SIMPLE_DISPLAY_TYPE, CERT_OPEN_STORE_FLAGS,
    CERT_STORE_ADD_REPLACE_EXISTING, CERT_STORE_PROV_SYSTEM_W, CERT_SYSTEM_STORE_CURRENT_USER,
    CertAddCertificateContextToStore, CertCloseStore, CertCreateCertificateContext,
    CertDeleteCertificateFromStore, CertDuplicateCertificateContext, CertEnumCertificatesInStore,
    CertFindCertificateInStore, CertFreeCertificateContext, CertGetNameStringW, CertOpenStore,
    HCERTSTORE, X509_ASN_ENCODING,
};

struct Store(HCERTSTORE);

impl Drop for Store {
    fn drop(&mut self) {
        // SAFETY: the handle is valid, and nothing uses it later.
        unsafe { CertCloseStore(self.0, 0) };
    }
}

impl Store {
    fn open() -> Result<Self> {
        let name: Vec<u16> = "Root\0".encode_utf16().collect();
        // SAFETY: the name ends with 0.
        let store = unsafe {
            CertOpenStore(
                CERT_STORE_PROV_SYSTEM_W,
                0,
                0,
                CERT_SYSTEM_STORE_CURRENT_USER as CERT_OPEN_STORE_FLAGS,
                name.as_ptr().cast(),
            )
        };
        if store.is_null() {
            return Err(last("open the root store"));
        }
        Ok(Self(store))
    }

    /// The certificates with a name that starts with `prefix`. The caller
    /// frees them.
    fn named(&self, prefix: &str) -> Vec<*const CERT_CONTEXT> {
        let mut found = Vec::new();
        let mut cert: *const CERT_CONTEXT = null();
        // SAFETY: each call frees the certificate before it, so the list has
        // its own references. The buffer has the size that is passed.
        unsafe {
            loop {
                cert = CertEnumCertificatesInStore(self.0, cert);
                if cert.is_null() {
                    return found;
                }
                let mut name = [0u16; 256];
                let kind = CERT_NAME_SIMPLE_DISPLAY_TYPE;
                let size = name.len() as u32;
                let len = CertGetNameStringW(cert, kind, 0, null(), name.as_mut_ptr(), size);
                let name = &name[..(len as usize).saturating_sub(1)];
                if String::from_utf16_lossy(name).starts_with(prefix) {
                    found.push(CertDuplicateCertificateContext(cert).cast_const());
                }
            }
        }
    }
}

struct Root {
    store: Store,
    cert: *const CERT_CONTEXT,
}

impl Drop for Root {
    fn drop(&mut self) {
        // SAFETY: the certificate is valid or null, and nothing uses it later.
        unsafe {
            if !self.cert.is_null() {
                CertFreeCertificateContext(self.cert);
            }
        }
    }
}

impl Root {
    fn open(ca: &Authority) -> Result<Self> {
        let store = Store::open()?;
        // SAFETY: the certificate has the given length.
        unsafe {
            let cert = CertCreateCertificateContext(
                X509_ASN_ENCODING,
                ca.der.as_ptr(),
                ca.der.len() as u32,
            );
            let root = Self { store, cert };
            if cert.is_null() {
                return Err(last("read the CA"));
            }
            Ok(root)
        }
    }

    /// The copy in the store. The caller frees it.
    fn find(&self) -> *const CERT_CONTEXT {
        // SAFETY: the handles are valid.
        unsafe {
            CertFindCertificateInStore(
                self.store.0,
                X509_ASN_ENCODING,
                0,
                CERT_FIND_EXISTING,
                self.cert.cast(),
                null(),
            )
        }
    }
}

pub fn state(ca: &Authority) -> Result<State> {
    let found = Root::open(ca)?.find();
    if found.is_null() {
        return Ok((TrustState::NotTrusted, None));
    }
    // SAFETY: `find` gave it to this function.
    unsafe { CertFreeCertificateContext(found) };
    Ok((TrustState::Trusted, None))
}

pub fn install(ca: &Authority) -> Result<()> {
    let root = Root::open(ca)?;
    // SAFETY: the handles are valid. The call needs no copy of the entry.
    dialog::in_front(|| unsafe {
        check(CertAddCertificateContextToStore(
            root.store.0,
            root.cert,
            CERT_STORE_ADD_REPLACE_EXISTING,
            null_mut(),
        ))
    })
    .map_err(|e| error("add the CA to the root store", e))
}

/// Also removes an earlier CA, which has no private key.
pub fn remove(_ca: &Authority) -> Result<()> {
    remove_all(false)
}

/// The store has a local CA of Webstack.
pub fn found() -> Result<bool> {
    let store = Store::open()?;
    let certs = store.named(crate::authority::NAME);
    for &cert in &certs {
        // SAFETY: `named` gave it to this function.
        unsafe { CertFreeCertificateContext(cert) };
    }
    Ok(!certs.is_empty())
}

/// Removes each local CA of Webstack, also one from an earlier data folder.
/// `silent`: fails if there is one, because Windows shows a dialog.
pub fn remove_all(silent: bool) -> Result<()> {
    let store = Store::open()?;
    let mut result = Ok(());
    for cert in store.named(crate::authority::NAME) {
        if silent || result.is_err() {
            // SAFETY: `named` gave it to this function.
            unsafe { CertFreeCertificateContext(cert) };
            if silent {
                let message = "the trust in the local CA needs a dialog";
                result = Err(RpcError::new(ErrorCode::Cancelled, message, None));
            }
        } else {
            result = delete(cert);
        }
    }
    result
}

fn delete(found: *const CERT_CONTEXT) -> Result<()> {
    // SAFETY: `found` is valid, and this call frees it.
    match dialog::in_front(|| unsafe { check(CertDeleteCertificateFromStore(found)) }) {
        Err(e) if e.raw_os_error() != Some(CRYPT_E_NOT_FOUND) => {
            Err(error("remove the CA from the root store", e))
        }
        _ => Ok(()),
    }
}

/// Reads the error code at once, before another call changes it.
fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn last(what: &str) -> RpcError {
    error(what, io::Error::last_os_error())
}

fn error(what: &str, e: io::Error) -> RpcError {
    // Windows gives the code as it is, or as an HRESULT.
    let hresult = (0x8007_0000 | ERROR_CANCELLED) as i32;
    let code = match e.raw_os_error() {
        Some(c) if c == ERROR_CANCELLED as i32 || c == hresult => ErrorCode::Cancelled,
        _ => ErrorCode::ToolFailed,
    };
    RpcError::new(code, format!("could not {what}"), Some(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_certificates_by_name() {
        let store = Store::open().unwrap();
        // The store also shows the certificates of the computer.
        let all = store.named("");
        assert!(!all.is_empty());
        for cert in all {
            // SAFETY: `named` gave it to this function.
            unsafe { CertFreeCertificateContext(cert) };
        }
        assert!(store.named("No certificate has this name").is_empty());
    }
}
