//! Download one artifact to `<dir>/<sha256>.part`, with HTTP range resume,
//! then check `size` and `sha256` (architecture.md 5.2).

use crate::model::Artifact;
use crate::{Error, Result};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::thread;
use std::time::{Duration, Instant};

/// Progress callback: bytes so far, total bytes.
pub type Progress<'a> = &'a mut dyn FnMut(u64, u64);

/// A download with no new data for this time has failed.
const STALL: Duration = Duration::from_secs(60);
/// How often a download looks at its cancel flag.
const CANCEL_STEP: Duration = Duration::from_millis(100);
/// Limit for a file with no fixed size.
const MAX_UNKNOWN: u64 = 200 * 1024 * 1024;
/// Limit for [`Downloader::get`].
const GET_TIMEOUT: Duration = Duration::from_secs(60);

pub struct Downloader {
    agent: ureq::Agent,
    /// Only for tests with a local server. Production URLs are HTTPS (catalog.md 5).
    allow_http: bool,
}

/// What the network thread sends.
enum Net {
    /// The server continues the file, or sends it from the start.
    Start {
        resumed: bool,
        length: Option<u64>,
    },
    Data(Vec<u8>),
    End,
    Failed(String),
}

impl Default for Downloader {
    fn default() -> Self {
        Self::new()
    }
}

impl Downloader {
    pub fn new() -> Self {
        // TLS: rustls (aws-lc-rs, with post-quantum key exchange) and the
        // system trust store, so a company proxy CA in the system store works.
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build();
        // `timeout_recv_body` would limit the whole body, so a large file on
        // a slow line would fail. `STALL` covers the body.
        let agent = ureq::Agent::config_builder()
            .tls_config(tls)
            .https_only(true)
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_recv_response(Some(Duration::from_secs(60)))
            .user_agent(concat!("webstack/", env!("CARGO_PKG_VERSION")))
            .build()
            .into();
        Self {
            agent,
            allow_http: false,
        }
    }

    /// A downloader with no proxy, for tests against 127.0.0.1.
    pub fn for_local_tests() -> Self {
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .proxy(None)
            .build()
            .into();
        Self {
            agent,
            allow_http: true,
        }
    }

    /// Gets a small file, for example the catalog.
    pub fn get(&self, url: &str, max_bytes: u64) -> Result<Vec<u8>> {
        self.check_url(url)?;
        let failed = |e: ureq::Error| {
            let proxy = through_proxy(&self.agent, url);
            Error::Download(format!("{url}: {e}{proxy}"))
        };
        let mut resp = self
            .agent
            .get(url)
            .config()
            .timeout_global(Some(GET_TIMEOUT))
            .build()
            .call()
            .map_err(failed)?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Err(Error::Download(format!("{url}: HTTP {status}")));
        }
        resp.body_mut()
            .with_config()
            .limit(max_bytes)
            .read_to_vec()
            .map_err(failed)
    }

    /// Downloads the artifact into `dir`. Tries `url`, then each mirror.
    /// Returns the path of the checked file. A wrong size or hash deletes the
    /// file. A stop by `cancel` keeps the `.part` file for resume.
    pub fn fetch(
        &self,
        art: &Artifact,
        dir: &Path,
        cancel: &AtomicBool,
        progress: Progress,
    ) -> Result<PathBuf> {
        let sha = art.sha256.to_ascii_lowercase();
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::BadCatalog(format!("sha256 {sha}")));
        }
        fs::create_dir_all(dir)?;
        let done = dir.join(&sha);
        if done.is_file() && check_file(&done, art.size, &sha).is_ok() {
            progress(art.size, art.size);
            return Ok(done);
        }
        let part = dir.join(format!("{sha}.part"));
        let mut errors = Vec::new();
        let mut mismatch = false;
        for url in std::iter::once(&art.url).chain(art.mirrors.iter()) {
            let result = self
                .fetch_url(url, &part, Some(art.size), cancel, progress)
                .and_then(|()| check_file(&part, art.size, &sha));
            match result {
                Ok(()) => {
                    fs::rename(&part, &done)?;
                    return Ok(done);
                }
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(e) => {
                    if matches!(e, Error::HashMismatch(_)) {
                        mismatch = true;
                        let _ = fs::remove_file(&part);
                    }
                    errors.push(format!("{url}: {e}"));
                }
            }
        }
        let errors = errors.join("; ");
        Err(if mismatch {
            Error::HashMismatch(errors)
        } else {
            Error::Download(errors)
        })
    }

    /// Downloads a file that has no fixed size and hash. The caller must
    /// check it in a different way. It always starts from the beginning.
    pub fn fetch_unknown(
        &self,
        url: &str,
        path: &Path,
        cancel: &AtomicBool,
        progress: Progress,
    ) -> Result<()> {
        if path.exists() {
            fs::remove_file(path)?;
        }
        self.fetch_url(url, path, None, cancel, progress)
    }

    fn check_url(&self, url: &str) -> Result<()> {
        if url.starts_with("https://") || (self.allow_http && url.starts_with("http://")) {
            return Ok(());
        }
        Err(Error::Download(format!("not an HTTPS URL: {url}")))
    }

    fn fetch_url(
        &self,
        url: &str,
        part: &Path,
        size: Option<u64>,
        cancel: &AtomicBool,
        progress: Progress,
    ) -> Result<()> {
        self.check_url(url)?;
        let limit = size.unwrap_or(MAX_UNKNOWN);
        let mut total = size.unwrap_or(0);
        let mut have = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
        if have > limit {
            fs::remove_file(part)?;
            have = 0;
        }
        if have > 0 && Some(have) == size {
            return Ok(());
        }
        // The request has its own thread, because a read can block for a long
        // time and `cancel` must work at once. The thread ends when `rx` is
        // gone or the server closes the connection.
        let (tx, rx) = sync_channel(16);
        let (agent, target) = (self.agent.clone(), url.to_string());
        thread::spawn(move || {
            let end = match receive(&agent, &target, have, &tx) {
                Ok(()) => Net::End,
                Err(m) => Net::Failed(m),
            };
            let _ = tx.send(end);
        });
        let mut file = None;
        let mut got = have;
        let mut last_data = Instant::now();
        let mut last_progress = Instant::now();
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let msg = match rx.recv_timeout(CANCEL_STEP) {
                Ok(m) => m,
                Err(RecvTimeoutError::Timeout) if last_data.elapsed() < STALL => continue,
                Err(_) => return Err(Error::Download("the server sends no data".into())),
            };
            last_data = Instant::now();
            match msg {
                Net::Start { resumed, length } => {
                    if size.is_none() {
                        total = length.unwrap_or(0);
                    }
                    file = Some(if resumed {
                        OpenOptions::new().append(true).open(part)?
                    } else {
                        got = 0;
                        File::create(part)?
                    });
                    progress(got, total);
                }
                Net::Data(data) => {
                    got += data.len() as u64;
                    if got > limit {
                        return Err(Error::HashMismatch(format!("more than {limit} bytes")));
                    }
                    if let Some(f) = &mut file {
                        f.write_all(&data)?;
                    }
                    if last_progress.elapsed() >= Duration::from_millis(250) {
                        progress(got, total);
                        last_progress = Instant::now();
                    }
                }
                Net::End => break,
                Net::Failed(m) => return Err(Error::Download(m)),
            }
        }
        progress(got, total);
        Ok(())
    }
}

/// Names the proxy of a request, because an error can come from the proxy and
/// not from the server. Empty if the request uses no proxy.
fn through_proxy(agent: &ureq::Agent, url: &str) -> String {
    let uri = url.parse::<ureq::http::Uri>().ok();
    match (agent.config().proxy(), uri) {
        (Some(p), Some(uri)) if !p.is_no_proxy(&uri) => {
            format!(" (through the proxy {}:{})", p.host(), p.port())
        }
        _ => String::new(),
    }
}

/// Runs one request and sends its body. Returns the error text.
fn receive(
    agent: &ureq::Agent,
    url: &str,
    have: u64,
    tx: &SyncSender<Net>,
) -> std::result::Result<(), String> {
    let mut req = agent.get(url);
    if have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
    }
    let resp = req
        .call()
        .map_err(|e| format!("{e}{}", through_proxy(agent, url)))?;
    let resumed = match resp.status().as_u16() {
        206 if have > 0 => true,
        200 => false,
        status => return Err(format!("HTTP {status}")),
    };
    let length = resp.body().content_length();
    // A send fails when the caller has stopped.
    if tx.send(Net::Start { resumed, length }).is_err() {
        return Ok(());
    }
    let mut reader = resp.into_body().into_reader();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 || tx.send(Net::Data(buf[..n].to_vec())).is_err() {
            return Ok(());
        }
    }
}

/// Checks the size and the SHA256 of a file.
pub fn check_file(path: &Path, size: u64, sha256: &str) -> Result<()> {
    let len = fs::metadata(path)?.len();
    if len != size {
        return Err(Error::HashMismatch(format!("size {len}, expected {size}")));
    }
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    let got = hex::encode(h.finalize());
    if !got.eq_ignore_ascii_case(sha256) {
        return Err(Error::HashMismatch(format!(
            "sha256 {got}, expected {sha256}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_names_the_proxy_but_not_its_password() {
        let proxy = ureq::Proxy::builder(ureq::ProxyProtocol::Http)
            .host("127.0.0.1")
            .port(9)
            .username("user")
            .password("secret")
            .no_proxy("direct.test")
            .build()
            .unwrap();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(Some(proxy))
            .build()
            .into();
        let part = " (through the proxy 127.0.0.1:9)";
        assert_eq!(through_proxy(&agent, "https://a.test/x"), part);
        assert_eq!(through_proxy(&agent, "https://direct.test/x"), "");
        let downloader = Downloader {
            agent,
            allow_http: false,
        };
        let error = downloader.get("https://a.test/x", 10).unwrap_err();
        assert!(error.to_string().ends_with(part), "{error}");
        let direct = Downloader::for_local_tests();
        assert_eq!(through_proxy(&direct.agent, "https://a.test/x"), "");
    }
}
