//! The local certificate authority, the project certificates and the trust
//! stores (functional spec 9, architecture.md 10).
//!
//! [`Certs`] adds the methods `ca.*`, `cert.*` and `trust.*` to the
//! supervisor. It does not know the project model: the core says which
//! hostnames a certificate has.

mod authority;
mod bundle;
mod cert;
mod files;
mod trust;

pub use authority::delete_key;
pub use trust::SystemStore;
#[cfg(windows)]
pub use trust::{in_windows, remove_from_windows};

use authority::Authority;
use serde_json::Value;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use trust::Trust;
use webstack_rpc::{
    CaBundle, CaBundleResult, CertIssue, ErrorCode, RpcError, TrustChange, TrustStatus,
    TrustStatusResult, method,
};
use webstack_supervisor::methods::{Context, Methods, params};

type Result<T> = std::result::Result<T, RpcError>;

/// The certificate methods of the companion.
#[derive(Default)]
pub struct Certs {
    system: Option<Box<dyn SystemStore>>,
    /// Two calls must not write the same file.
    files: Mutex<()>,
    /// A trust change can wait for a dialog, so it does not hold `files`.
    trust: Mutex<()>,
}

impl Certs {
    /// `system` is the helper, on Linux.
    pub fn new(system: Option<Box<dyn SystemStore>>) -> Self {
        Self {
            system,
            ..Self::default()
        }
    }

    fn change(&self, data: &Path, p: TrustChange, install: bool) -> Result<Value> {
        #[cfg(windows)]
        if !install && Authority::load(data)?.is_none() && trust::in_windows()? {
            // An earlier installation can have its CA in the store.
            let _one = lock(&self.trust);
            trust::remove_from_windows(false)?;
            let status = trust::nothing().into_iter().find(|s| s.store == p.store);
            return value(status);
        }
        let ca = {
            let _files = lock(&self.files);
            if install {
                Authority::ensure(data)?.0
            } else {
                Authority::load(data)?.ok_or_else(|| {
                    RpcError::new(ErrorCode::NotFound, "there is no local CA", None)
                })?
            }
        };
        let _one = lock(&self.trust);
        let trust = Trust::new(&ca, p.certutil.as_deref(), self.system.as_deref());
        if install {
            trust.install(p.store)?;
        } else {
            trust.remove(p.store)?;
        }
        value(trust.status(p.store))
    }
}

impl Methods for Certs {
    fn names(&self) -> &'static [&'static str] {
        &[
            method::CA_ENSURE,
            method::CA_BUNDLE,
            method::CERT_ISSUE,
            method::TRUST_STATUS,
            method::TRUST_INSTALL,
            method::TRUST_REMOVE,
        ]
    }

    fn call(&self, name: &str, v: Value, cx: &Context) -> Result<Value> {
        let data = cx.data.as_deref().ok_or_else(|| {
            RpcError::new(ErrorCode::NotSupported, "there is no data folder", None)
        })?;
        match name {
            method::CA_ENSURE => {
                let _files = lock(&self.files);
                let (ca, created) = Authority::ensure(data)?;
                value(ca.info(created))
            }
            method::CA_BUNDLE => {
                let p: CaBundle = params(v)?;
                let _files = lock(&self.files);
                let (ca, _) = Authority::ensure(data)?;
                let path = bundle::write(&ca, p.base.as_deref().map(Path::new))?;
                value(CaBundleResult {
                    path: path.map(|p| files::text(&p)),
                })
            }
            method::CERT_ISSUE => {
                let p: CertIssue = params(v)?;
                let _files = lock(&self.files);
                let (ca, _) = Authority::ensure(data)?;
                value(cert::issue(&ca, data, &p)?)
            }
            method::TRUST_STATUS => {
                let p: TrustStatus = params(v)?;
                let ca = {
                    let _files = lock(&self.files);
                    Authority::load(data)?
                };
                value(TrustStatusResult {
                    ca: ca.as_ref().map(|ca| ca.info(false)),
                    stores: match &ca {
                        Some(ca) => {
                            Trust::new(ca, p.certutil.as_deref(), self.system.as_deref()).all()
                        }
                        None => trust::nothing(),
                    },
                })
            }
            method::TRUST_INSTALL => self.change(data, params(v)?, true),
            method::TRUST_REMOVE => self.change(data, params(v)?, false),
            _ => Err(RpcError::new(
                ErrorCode::MethodNotFound,
                format!("unknown method {name}"),
                None,
            )),
        }
    }
}

/// The locks protect files, not memory, so a panic of another call does not
/// make them unusable.
fn lock(m: &Mutex<()>) -> MutexGuard<'_, ()> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn value(v: impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(v).map_err(|e| internal("encode the result", e))
}

fn internal(what: &str, e: impl std::fmt::Display) -> RpcError {
    RpcError::new(
        ErrorCode::Internal,
        format!("could not {what}"),
        Some(e.to_string()),
    )
}
