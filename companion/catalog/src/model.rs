//! Catalog types (catalog.md 3 to 6). Unknown fields are ignored, so a
//! catalog with new optional fields still reads.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// The schema versions this app can read (catalog.md 2 step 2).
pub const SCHEMA: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Catalog {
    pub schema: u32,
    pub platform: String,
    #[ts(type = "number")]
    pub sequence: u64,
    pub generated: String,
    pub expires: String,
    #[serde(default)]
    pub min_app: Option<String>,
    #[serde(default)]
    pub app: Option<AppRelease>,
    #[serde(default)]
    pub revoked_keys: Vec<String>,
    #[serde(default)]
    pub packages: Vec<Package>,
    #[serde(default)]
    pub sysdeps: Vec<Sysdep>,
}

/// Software outside the data folder that a build needs (catalog.md 7).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogSysdep")]
pub struct Sysdep {
    pub id: String,
    pub name: String,
    pub check: SysdepCheck,
    pub install: SysdepSource,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogSysdepCheck")]
pub struct SysdepCheck {
    /// All must be there. A path can start with `%SystemRoot%`.
    pub files: Vec<String>,
    #[serde(default)]
    pub min_file_version: Option<String>,
}

/// The vendor changes the file, so there is no hash. The signature of the
/// vendor replaces it.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogSysdepSource")]
pub struct SysdepSource {
    pub url: String,
    pub verify: SysdepVerify,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogSysdepVerify")]
pub struct SysdepVerify {
    /// The organization in the certificate of the signer.
    pub authenticode_subject: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogApp")]
pub struct AppRelease {
    pub version: String,
    pub page: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogPackage")]
pub struct Package {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub licence: Option<String>,
    #[serde(default)]
    pub hosting: Option<String>,
    #[serde(default)]
    pub lines: Vec<Line>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogLine")]
pub struct Line {
    pub line: String,
    #[serde(default)]
    pub eol: Option<String>,
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub builds: Vec<Build>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogBuild")]
pub struct Build {
    pub version: String,
    pub revision: u32,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub requires: Vec<Requirement>,
    pub artifacts: Vec<Artifact>,
    #[serde(default)]
    #[ts(type = "unknown[]")]
    pub extensions: Vec<Value>,
    #[serde(default)]
    #[ts(type = "unknown")]
    pub layout: Value,
    /// SPDX ids of all parts.
    #[serde(default)]
    pub licences: Vec<String>,
    /// The licence texts: a folder in the build, or a page of the vendor.
    #[serde(default)]
    pub notices: Option<String>,
    #[serde(default)]
    #[ts(type = "unknown")]
    pub source: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogRequirement")]
pub struct Requirement {
    /// ID of a [`Sysdep`].
    pub id: String,
    /// `min_file_version` of the sysdep applies if this is not there.
    #[serde(default)]
    pub min_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogFormat")]
pub enum Format {
    #[serde(rename = "tar.zst")]
    TarZst,
    #[serde(rename = "tar.xz")]
    TarXz,
    #[serde(rename = "tar.gz")]
    TarGz,
    #[serde(rename = "zip")]
    Zip,
    /// Not an archive: `target` is the path of the file.
    #[serde(rename = "file")]
    File,
    /// From a newer catalog. [`Catalog::drop_unknown`] removes these builds.
    #[serde(other)]
    #[ts(skip)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, rename = "CatalogArtifact")]
pub struct Artifact {
    pub role: String,
    pub url: String,
    #[serde(default)]
    pub mirrors: Vec<String>,
    #[ts(type = "number")]
    pub size: u64,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub unpacked_size: Option<u64>,
    pub sha256: String,
    pub format: Format,
    #[serde(default)]
    pub strip: u32,
    #[serde(default = "dot")]
    pub target: String,
    /// Paths that the companion does not unpack.
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub exclude: Vec<String>,
    /// Only the companion uses this list. It is long, so the core does not get it.
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub relocate: Vec<RelocateEntry>,
}

fn dot() -> String {
    ".".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelocateMode {
    Text,
    Binary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelocateEntry {
    pub path: String,
    pub mode: RelocateMode,
    pub placeholder: String,
}

/// A build with its place in the catalog.
#[derive(Clone, Copy)]
pub struct Item<'a> {
    pub package: &'a Package,
    pub line: &'a Line,
    pub build: &'a Build,
}

impl Catalog {
    /// Removes the builds that this version of the app cannot unpack.
    pub fn drop_unknown(&mut self) {
        for line in self.packages.iter_mut().flat_map(|p| &mut p.lines) {
            line.builds
                .retain(|b| b.artifacts.iter().all(|a| a.format != Format::Unknown));
        }
    }

    /// The build with this exact version, and the package and line that have it.
    pub fn find(&self, package: &str, version: &str, revision: u32) -> Option<Item<'_>> {
        let package = self.package(package)?;
        package.lines.iter().find_map(|line| {
            let build = line
                .builds
                .iter()
                .find(|b| b.version == version && b.revision == revision)?;
            Some(Item {
                package,
                line,
                build,
            })
        })
    }

    pub fn sysdep(&self, id: &str) -> Option<&Sysdep> {
        self.sysdeps.iter().find(|s| s.id == id)
    }

    pub fn package(&self, id: &str) -> Option<&Package> {
        self.packages.iter().find(|p| p.id == id)
    }
}
