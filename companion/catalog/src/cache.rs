//! The cached catalog: `<data>/catalog/` (catalog.md 1, 2, UPD-3).
//!
//! `state.json` keeps the highest sequence and the revoked keys, so the
//! checks also work when the cached catalog is damaged.

use crate::download::Downloader;
use crate::verify::{self, Checked, Context, TrustedKey};
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

const MAX_CATALOG: u64 = 32 * 1024 * 1024;
const MAX_SIGNATURE: u64 = 64 * 1024;

/// Where the catalog comes from, and who may sign it.
pub struct Source {
    /// Folder of the catalog files, with no `/` at the end.
    pub url: String,
    pub keys: Vec<TrustedKey>,
    pub platform: &'static str,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct State {
    #[serde(default)]
    sequence: Option<u64>,
    /// When the app last got a valid catalog.
    #[serde(default)]
    fetched: Option<String>,
    #[serde(default)]
    revoked: Vec<String>,
}

pub struct Loaded {
    pub checked: Checked,
    pub fetched: Option<String>,
}

pub struct Cache<'a> {
    pub source: &'a Source,
    /// `<data>/catalog`
    pub dir: PathBuf,
}

impl Cache<'_> {
    fn name(&self) -> String {
        format!("catalog-{}.json", self.source.platform)
    }

    fn signature_name(&self) -> String {
        format!("{}.minisig2", self.name())
    }

    fn state(&self) -> State {
        fs::read(self.dir.join("state.json"))
            .ok()
            .and_then(|d| serde_json::from_slice(&d).ok())
            .unwrap_or_default()
    }

    fn check(&self, json: &[u8], signature: &[u8], state: &State) -> Result<Checked> {
        let signature = std::str::from_utf8(signature)
            .map_err(|_| Error::BadSignature("the file is not text".into()))?;
        verify::check(
            json,
            signature,
            &Context {
                keys: &self.source.keys,
                revoked: &state.revoked,
                cached_sequence: state.sequence,
                platform: self.source.platform,
                now: OffsetDateTime::now_utc(),
            },
        )
    }

    /// The cached catalog. `None` if there is none.
    pub fn load(&self) -> Result<Option<Loaded>> {
        let json = match fs::read(self.dir.join(self.name())) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            r => r?,
        };
        let signature = fs::read(self.dir.join(self.signature_name()))?;
        let state = self.state();
        Ok(Some(Loaded {
            checked: self.check(&json, &signature, &state)?,
            fetched: state.fetched,
        }))
    }

    /// Gets the current catalog, checks it and saves it.
    pub fn refresh(&self, dl: &Downloader) -> Result<Loaded> {
        let url = |name: String| format!("{}/{name}", self.source.url);
        let json = dl.get(&url(self.name()), MAX_CATALOG)?;
        let signature = dl.get(&url(self.signature_name()), MAX_SIGNATURE)?;
        let checked = self.check(&json, &signature, &self.state())?;
        let fetched = OffsetDateTime::now_utc().format(&Rfc3339).ok();
        let state = State {
            sequence: Some(checked.catalog.sequence),
            fetched: fetched.clone(),
            revoked: checked.revoked.clone(),
        };
        fs::create_dir_all(&self.dir)?;
        // First the state: a revoked key must stay revoked.
        let state = serde_json::to_vec_pretty(&state).map_err(io::Error::from)?;
        write(&self.dir.join("state.json"), &state)?;
        write(&self.dir.join(self.name()), &json)?;
        write(&self.dir.join(self.signature_name()), &signature)?;
        Ok(Loaded { checked, fetched })
    }
}

fn write(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut f = fs::File::create(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)
}
