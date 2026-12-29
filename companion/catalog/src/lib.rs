//! Catalog client (catalog.md, architecture.md 5).
//!
//! - [`verify`]: signature, `schema`, `platform`, `sequence`, `expires` (catalog.md 2).
//! - [`download`]: download to a `.part` file with resume, `size` and
//!   `sha256` check (architecture.md 5.2).
//! - [`unpack`]: own code for `tar.zst`, `tar.xz`, `tar.gz`, `zip`, with the
//!   path and symlink rules.
//! - [`relocate`]: conda placeholder replacement.
//! - [`install`]: unpack to a temporary folder, relocate, write `build.json`,
//!   rename into place (architecture.md 5.3).
//! - [`keys`]: the built-in public keys.
//! - [`sysdep`]: system dependencies outside the data folder (catalog.md 7).
//! - [`cache`]: the catalog in the data folder (UPD-3).
//! - [`methods`]: the RPC methods.

pub mod cache;
pub mod download;
mod error;
pub mod install;
pub mod keys;
pub mod methods;
pub mod model;
pub mod relocate;
pub mod sysdep;
pub mod unpack;
pub mod verify;

pub use error::{Error, Result};
