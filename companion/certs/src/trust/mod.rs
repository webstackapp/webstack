//! The places that can trust the local CA (TLS-2, TLS-3, TLS-4).
//!
//! The steps follow mkcert and use the tools of the system.

use crate::Result;
use crate::authority::Authority;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use webstack_rpc::{ErrorCode, RpcError, StoreStatus, TrustState, TrustStore};

#[cfg(windows)]
mod dialog;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(unix)]
mod nss;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{found as in_windows, remove_all as remove_from_windows};

/// The store that only root can change: the helper on Linux. One call
/// changes the system store and the Firefox policy.
pub trait SystemStore: Send + Sync {
    /// Adds the CA. It replaces an older one.
    fn install(&self, pem: &str) -> Result<()>;
    /// Removes the CA. It is not an error if there is none.
    fn remove(&self) -> Result<()>;
}

/// The stores of this system, in the order of the UI.
#[cfg(target_os = "macos")]
const STORES: &[TrustStore] = &[TrustStore::Keychain, TrustStore::FirefoxProfiles];
#[cfg(windows)]
const STORES: &[TrustStore] = &[TrustStore::WindowsUser];
#[cfg(target_os = "linux")]
const STORES: &[TrustStore] = &[
    TrustStore::System,
    TrustStore::FirefoxPolicy,
    TrustStore::NssChrome,
    TrustStore::FirefoxProfiles,
];

pub struct Trust<'a> {
    ca: &'a Authority,
    #[cfg_attr(windows, allow(dead_code))]
    certutil: Option<PathBuf>,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    system: Option<&'a dyn SystemStore>,
}

/// A state and the reason for it.
type State = (TrustState, Option<String>);

/// The store of Windows has a CA of an earlier installation.
#[cfg_attr(not(windows), allow(unused_variables))]
fn earlier(state: TrustState) -> bool {
    #[cfg(windows)]
    return state == TrustState::NotTrusted && windows::found().unwrap_or(false);
    #[cfg(not(windows))]
    false
}

/// The states when there is no CA.
pub fn nothing() -> Vec<StoreStatus> {
    STORES
        .iter()
        .map(|&store| StoreStatus {
            store,
            state: TrustState::NotTrusted,
            detail: None,
            earlier: earlier(TrustState::NotTrusted),
        })
        .collect()
}

impl<'a> Trust<'a> {
    pub fn new(
        ca: &'a Authority,
        certutil: Option<&str>,
        system: Option<&'a dyn SystemStore>,
    ) -> Self {
        Self {
            ca,
            certutil: certutil.map(PathBuf::from).or_else(find_certutil),
            system,
        }
    }

    pub fn all(&self) -> Vec<StoreStatus> {
        STORES.iter().map(|&s| self.status(s)).collect()
    }

    /// A store that cannot be read is `unavailable`, so one bad store does
    /// not hide the others.
    pub fn status(&self, store: TrustStore) -> StoreStatus {
        let (state, detail) = self.state(store).unwrap_or_else(|e| {
            let detail = e.data.detail.unwrap_or(e.message);
            (TrustState::Unavailable, Some(detail))
        });
        StoreStatus {
            store,
            state,
            detail,
            earlier: earlier(state),
        }
    }

    fn state(&self, store: TrustStore) -> Result<State> {
        match store {
            #[cfg(target_os = "macos")]
            TrustStore::Keychain => macos::state(self.ca),
            #[cfg(windows)]
            TrustStore::WindowsUser => windows::state(self.ca),
            #[cfg(target_os = "linux")]
            TrustStore::System => linux::system_state(self.ca),
            #[cfg(target_os = "linux")]
            TrustStore::FirefoxPolicy => linux::policy_state(self.ca),
            #[cfg(unix)]
            TrustStore::NssChrome | TrustStore::FirefoxProfiles if STORES.contains(&store) => {
                let system = store == TrustStore::FirefoxProfiles && self.firefox_uses_system();
                nss::state(self.ca, self.certutil.as_deref(), store, system)
            }
            _ => Err(other_system(store)),
        }
    }

    /// The store that Firefox reads in addition to its profiles has the CA.
    #[cfg(unix)]
    fn firefox_uses_system(&self) -> bool {
        #[cfg(target_os = "macos")]
        let state = macos::state(self.ca);
        #[cfg(target_os = "linux")]
        let state = linux::policy_state(self.ca);
        state.is_ok_and(|(s, _)| s == TrustState::Trusted)
    }

    pub fn install(&self, store: TrustStore) -> Result<()> {
        match store {
            #[cfg(target_os = "macos")]
            TrustStore::Keychain => macos::install(self.ca),
            #[cfg(windows)]
            TrustStore::WindowsUser => windows::install(self.ca),
            #[cfg(target_os = "linux")]
            TrustStore::System | TrustStore::FirefoxPolicy => self.system()?.install(&self.ca.pem),
            #[cfg(unix)]
            TrustStore::NssChrome | TrustStore::FirefoxProfiles if STORES.contains(&store) => {
                nss::install(self.ca, self.certutil.as_deref(), store)
            }
            _ => Err(other_system(store)),
        }
    }

    pub fn remove(&self, store: TrustStore) -> Result<()> {
        match store {
            #[cfg(target_os = "macos")]
            TrustStore::Keychain => macos::remove(self.ca),
            #[cfg(windows)]
            TrustStore::WindowsUser => windows::remove(self.ca),
            #[cfg(target_os = "linux")]
            TrustStore::System | TrustStore::FirefoxPolicy => self.system()?.remove(),
            #[cfg(unix)]
            TrustStore::NssChrome | TrustStore::FirefoxProfiles if STORES.contains(&store) => {
                nss::remove(self.certutil.as_deref(), store)
            }
            _ => Err(other_system(store)),
        }
    }

    #[cfg(target_os = "linux")]
    fn system(&self) -> Result<&'a dyn SystemStore> {
        self.system.ok_or_else(|| {
            RpcError::new(
                ErrorCode::NotSupported,
                "only the helper can change this store",
                None,
            )
        })
    }
}

fn other_system(store: TrustStore) -> RpcError {
    RpcError::new(
        ErrorCode::NotSupported,
        format!("this system has no store {store:?}"),
        None,
    )
}

/// The NSS tool of the system. Windows has another program with this name.
fn find_certutil() -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|d| d.is_absolute())
        .map(|d| d.join("certutil"))
        .find(|p| p.is_file())
}

/// Runs a tool of the system with no input, so it cannot wait for a password
/// on the terminal.
#[cfg_attr(windows, allow(dead_code))]
fn run(cmd: &mut Command) -> Result<Output> {
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| {
        let name = cmd.get_program().to_string_lossy();
        failed(&name, e.to_string())
    })?;
    if out.status.success() {
        return Ok(out);
    }
    let text = |b: &[u8]| String::from_utf8_lossy(b).trim().to_owned();
    let why = match text(&out.stderr) {
        e if e.is_empty() => text(&out.stdout),
        e => e,
    };
    let why = if why.is_empty() {
        out.status.to_string()
    } else {
        why
    };
    Err(failed(&cmd.get_program().to_string_lossy(), why))
}

fn failed(tool: &str, why: String) -> RpcError {
    RpcError::new(ErrorCode::ToolFailed, format!("{tool} failed"), Some(why))
}
