use std::fmt;
use webstack_rpc::{ErrorCode, RpcError};

/// Errors with a stable code for the RPC layer (architecture.md 6.1).
#[derive(Debug)]
pub enum Error {
    /// The signature is not valid for any trusted key.
    BadSignature(String),
    /// The signing key is in the revoked list.
    RevokedKey(String),
    /// `schema` is newer than this app knows (catalog.md 2 step 2).
    SchemaTooNew(u32),
    /// `platform` is not the platform of the app (catalog.md 2 step 3).
    WrongPlatform {
        expected: String,
        found: String,
    },
    /// `sequence` is lower than the cached one: replay (catalog.md 2 step 4).
    OldSequence {
        cached: u64,
        found: u64,
    },
    /// The JSON does not match the format.
    BadCatalog(String),
    /// Size or SHA256 of a download is wrong.
    HashMismatch(String),
    /// Download failed on every URL.
    Download(String),
    /// The archive breaks a path rule or cannot be read.
    BadArchive(String),
    /// Placeholder replacement failed.
    Relocate(String),
    /// The installer of a system dependency has no valid vendor signature.
    BadInstaller(String),
    /// The installer of a system dependency failed.
    Installer(String),
    /// The platform has no such function.
    NotSupported(&'static str),
    /// The caller stopped the work.
    Cancelled,
    /// A child or a task uses the build.
    InUse(String),
    /// The catalog does not have it.
    NotFound(String),
    Io(std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    /// Stable code for `data.code` in RPC errors.
    pub fn code(&self) -> ErrorCode {
        match self {
            Error::BadSignature(_) => ErrorCode::BadSignature,
            Error::RevokedKey(_) => ErrorCode::RevokedKey,
            Error::SchemaTooNew(_) => ErrorCode::SchemaTooNew,
            Error::WrongPlatform { .. } => ErrorCode::WrongPlatform,
            Error::OldSequence { .. } => ErrorCode::OldSequence,
            Error::BadCatalog(_) => ErrorCode::BadCatalog,
            Error::HashMismatch(_) => ErrorCode::HashMismatch,
            Error::Download(_) => ErrorCode::DownloadFailed,
            Error::BadArchive(_) => ErrorCode::BadArchive,
            Error::Relocate(_) => ErrorCode::RelocateFailed,
            Error::BadInstaller(_) => ErrorCode::BadSignature,
            Error::Installer(_) => ErrorCode::InstallFailed,
            Error::NotSupported(_) => ErrorCode::NotSupported,
            Error::Cancelled => ErrorCode::Cancelled,
            Error::InUse(_) => ErrorCode::BuildInUse,
            Error::NotFound(_) => ErrorCode::NotFound,
            Error::Io(_) => ErrorCode::IoError,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::BadSignature(m) => write!(f, "catalog signature is not valid: {m}"),
            Error::RevokedKey(k) => write!(f, "catalog is signed with revoked key {k}"),
            Error::SchemaTooNew(s) => write!(
                f,
                "catalog schema {s} is newer than this app; update the app"
            ),
            Error::WrongPlatform { expected, found } => {
                write!(f, "catalog is for {found}, this app is {expected}")
            }
            Error::OldSequence { cached, found } => {
                write!(
                    f,
                    "catalog sequence {found} is older than the cached {cached}"
                )
            }
            Error::BadCatalog(m) => write!(f, "catalog format: {m}"),
            Error::HashMismatch(m) => write!(f, "download check failed: {m}"),
            Error::Download(m) => write!(f, "download failed: {m}"),
            Error::BadArchive(m) => write!(f, "archive refused: {m}"),
            Error::Relocate(m) => write!(f, "relocate failed: {m}"),
            Error::BadInstaller(m) => write!(f, "installer refused: {m}"),
            Error::Installer(m) => write!(f, "the installer failed: {m}"),
            Error::NotSupported(m) => write!(f, "{m} is not supported on this system"),
            Error::Cancelled => write!(f, "cancelled"),
            Error::InUse(m) => write!(f, "the build is in use: {m}"),
            Error::NotFound(m) => write!(f, "{m} is not in the catalog"),
            Error::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<Error> for RpcError {
    fn from(e: Error) -> Self {
        RpcError::new(e.code(), e.to_string(), None)
    }
}
