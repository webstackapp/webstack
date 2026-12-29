//! Child output: one rotated log file per child, and live chunks for
//! subscribers (LOG-4).

use crate::Msg;
use base64::Engine;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use webstack_rpc::{LogSpec, OutputStream};

/// Live chunks that wait for the main loop. Above this, new chunks are
/// dropped, so a slow reader cannot block a child or fill the memory.
const MAX_IN_FLIGHT: usize = 256;

/// Adds a line to the log of the app, in the format of the app (LOG-1).
pub fn app_line(data: &Path, text: &str) -> std::io::Result<()> {
    let now = OffsetDateTime::now_utc();
    // The app writes milliseconds too.
    let now = now.replace_millisecond(now.millisecond()).unwrap_or(now);
    let time = now.format(&Rfc3339).map_err(std::io::Error::other)?;
    // The app makes this file. Without it, no app uses the folder.
    let mut file = OpenOptions::new()
        .append(true)
        .open(data.join("logs/app/app.log"))?;
    // One write, because the app can write at the same time.
    file.write_all(format!("{time} [info] {text}\n").as_bytes())
}

/// A log file that becomes `<file>.1`, `<file>.2`, ... when it is full.
pub struct RotatingLog {
    path: PathBuf,
    file: Option<File>,
    size: u64,
    max_bytes: u64,
    keep: u32,
    /// The last line has no end yet.
    open_line: bool,
}

impl RotatingLog {
    pub fn open(path: PathBuf, spec: &LogSpec) -> std::io::Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let (file, size) = open_append(&path)?;
        Ok(Self {
            path,
            file: Some(file),
            size,
            max_bytes: spec.max_bytes.max(1),
            keep: spec.keep,
            open_line: false,
        })
    }

    fn numbered(&self, n: u32) -> PathBuf {
        let mut s = self.path.clone().into_os_string();
        s.push(format!(".{n}"));
        s.into()
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        self.file = None; // Windows cannot rename an open file in all cases.
        if self.keep == 0 {
            std::fs::remove_file(&self.path)?;
        } else {
            let _ = std::fs::remove_file(self.numbered(self.keep));
            for n in (1..self.keep).rev() {
                let _ = std::fs::rename(self.numbered(n), self.numbered(n + 1));
            }
            std::fs::rename(&self.path, self.numbered(1))?;
        }
        Ok(())
    }

    /// Writes a chunk. A full disk or a rotation error loses log lines, but
    /// it does not stop the child.
    pub fn write(&mut self, data: &[u8]) {
        if self.size > 0
            && self.size + data.len() as u64 > self.max_bytes
            && let Err(e) = self.rotate()
        {
            log_line!("supervisor: cannot rotate {}: {e}", self.path.display());
        }
        if self.file.is_none() {
            match open_append(&self.path) {
                Ok((f, size)) => {
                    self.file = Some(f);
                    self.size = size;
                }
                Err(_) => return,
            }
        }
        if let Some(f) = &mut self.file
            && f.write_all(data).is_ok()
        {
            self.size += data.len() as u64;
            self.open_line = data.last().is_some_and(|b| *b != b'\n');
        }
    }

    /// The log viewer shows only complete lines, so the last one gets an end.
    fn end_line(&mut self) {
        if self.open_line {
            self.write(b"\n");
        }
    }
}

fn open_append(path: &Path) -> std::io::Result<(File, u64)> {
    let mut o = OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let f = o.open(path)?;
    let size = f.metadata()?.len();
    Ok((f, size))
}

/// The output of one child id. It stays the same across restarts.
#[derive(Clone)]
pub struct Output {
    stdout: Option<Arc<Mutex<RotatingLog>>>,
    stderr: Option<Arc<Mutex<RotatingLog>>>,
    pub subscribed: Arc<AtomicBool>,
    pub in_flight: Arc<AtomicUsize>,
}

impl Output {
    /// Without `stderr`, both streams go to the same file.
    pub fn new(stdout: Option<RotatingLog>, stderr: Option<RotatingLog>) -> Self {
        let share = |l: RotatingLog| Arc::new(Mutex::new(l));
        let stdout = stdout.map(share);
        Self {
            stderr: stderr.map(share).or_else(|| stdout.clone()),
            stdout,
            subscribed: Arc::new(AtomicBool::new(false)),
            in_flight: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Reads a stream until it closes. The pipe must always be read, or the
    /// child blocks when the pipe is full. It drops `reads` when the log is
    /// complete.
    pub fn pump(
        &self,
        id: &str,
        stream: OutputStream,
        mut from: impl Read + Send + 'static,
        tx: &Sender<Msg>,
        reads: Sender<()>,
    ) {
        let (this, id, tx) = (self.clone(), id.to_string(), tx.clone());
        let log = match stream {
            OutputStream::Stdout => self.stdout.clone(),
            OutputStream::Stderr => self.stderr.clone(),
        };
        thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            loop {
                let n = match from.read(&mut buf) {
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                if let Some(log) = &log
                    && let Ok(mut log) = log.lock()
                {
                    log.write(&buf[..n]);
                }
                if this.subscribed.load(Ordering::Relaxed)
                    && this.in_flight.load(Ordering::Relaxed) < MAX_IN_FLIGHT
                {
                    this.in_flight.fetch_add(1, Ordering::Relaxed);
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    let _ = tx.send(Msg::Output {
                        id: id.clone(),
                        stream,
                        data,
                        in_flight: this.in_flight.clone(),
                    });
                }
            }
            if let Some(log) = &log
                && let Ok(mut log) = log.lock()
            {
                log.end_line();
            }
            drop(reads);
        });
    }
}

/// Reads a stream to its end and keeps the first 64 KiB.
pub fn capture(from: Option<impl Read>) -> String {
    const KEEP: u64 = 64 * 1024;
    let mut out = Vec::new();
    if let Some(mut from) = from {
        let _ = from.by_ref().take(KEEP).read_to_end(&mut out);
        let _ = std::io::copy(&mut from, &mut std::io::sink());
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_and_keeps_a_limited_number() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs/a.log");
        let spec = LogSpec {
            file: String::new(),
            stderr_file: None,
            max_bytes: 10,
            keep: 2,
        };
        let mut log = RotatingLog::open(path.clone(), &spec).unwrap();
        for chunk in ["one-one-", "two-two-", "three---", "four----"] {
            log.write(chunk.as_bytes());
        }
        let read = |p: &str| std::fs::read_to_string(dir.path().join("logs").join(p)).ok();
        assert_eq!(read("a.log").as_deref(), Some("four----"));
        assert_eq!(read("a.log.1").as_deref(), Some("three---"));
        assert_eq!(read("a.log.2").as_deref(), Some("two-two-"));
        assert_eq!(read("a.log.3"), None);

        // A new start appends, and a chunk larger than the limit is kept whole.
        let mut log = RotatingLog::open(path, &spec).unwrap();
        log.write(b"x");
        assert_eq!(read("a.log").as_deref(), Some("four----x"));
        log.write(b"longer than ten bytes");
        assert_eq!(read("a.log").as_deref(), Some("longer than ten bytes"));
        log.end_line();
        log.end_line();
        assert_eq!(read("a.log").as_deref(), Some("\n"));
    }
}
