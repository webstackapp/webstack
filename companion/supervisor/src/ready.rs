//! Ready checks (architecture.md 4.5).

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;
use webstack_rpc::ReadySpec;

const STEP: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, PartialEq)]
pub enum Check {
    Tcp(String),
    /// The server sends the first bytes.
    Greeting(String),
    Unix(PathBuf),
    Http {
        addr: String,
        path: String,
    },
}

impl Check {
    pub fn parse(
        spec: &ReadySpec,
        resolve: impl Fn(&str) -> PathBuf,
    ) -> Result<Check, &'static str> {
        match (&spec.tcp, &spec.unix, &spec.http) {
            (Some(addr), None, None) if spec.greeting => Ok(Check::Greeting(addr.clone())),
            (Some(addr), None, None) => Ok(Check::Tcp(addr.clone())),
            (None, Some(path), None) if cfg!(unix) => Ok(Check::Unix(resolve(path))),
            (None, Some(_), None) => Err("ready.unix is not available on this platform"),
            (None, None, Some(url)) => {
                let rest = url
                    .strip_prefix("http://")
                    .ok_or("ready.http must start with http://")?;
                let (addr, path) = match rest.find('/') {
                    Some(i) => (&rest[..i], &rest[i..]),
                    None => (rest, "/"),
                };
                if url.contains(char::is_whitespace) {
                    return Err("ready.http is not a valid URL");
                }
                let addr = if addr.contains(':') {
                    addr.to_string()
                } else {
                    format!("{addr}:80")
                };
                Ok(Check::Http {
                    addr,
                    path: path.to_string(),
                })
            }
            _ => Err("ready needs exactly one of tcp, unix, http"),
        }
    }

    pub fn passes(&self) -> bool {
        match self {
            Check::Tcp(addr) => connect(addr).is_some(),
            Check::Greeting(addr) => greets(addr).is_some(),
            #[cfg(unix)]
            Check::Unix(path) => std::os::unix::net::UnixStream::connect(path).is_ok(),
            #[cfg(not(unix))]
            Check::Unix(_) => false,
            Check::Http { addr, path } => {
                http_status(addr, path).is_some_and(|status| (200..500).contains(&status))
            }
        }
    }
}

fn connect(addr: &str) -> Option<TcpStream> {
    addr.to_socket_addrs()
        .ok()?
        .find_map(|a| TcpStream::connect_timeout(&a, STEP).ok())
}

fn greets(addr: &str) -> Option<()> {
    let mut s = connect(addr)?;
    s.set_read_timeout(Some(STEP)).ok()?;
    s.read_exact(&mut [0]).ok()
}

fn http_status(addr: &str, path: &str) -> Option<u16> {
    let mut s = connect(addr)?;
    s.set_read_timeout(Some(STEP)).ok()?;
    s.set_write_timeout(Some(STEP)).ok()?;
    // One write: a server can answer and close after the first part.
    let request = format!("GET {path} HTTP/1.0\r\nHost: {addr}\r\n\r\n");
    s.write_all(request.as_bytes()).ok()?;
    // "HTTP/1.1 200" is enough.
    let mut head = [0u8; 12];
    s.read_exact(&mut head).ok()?;
    let head = std::str::from_utf8(&head).ok()?;
    head.strip_prefix("HTTP/1.")?.get(2..5)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn spec(tcp: Option<&str>, http: Option<&str>) -> ReadySpec {
        ReadySpec {
            tcp: tcp.map(Into::into),
            greeting: false,
            unix: None,
            http: http.map(Into::into),
            timeout_ms: 1,
        }
    }

    #[test]
    fn parse() {
        let p = |s| Check::parse(&s, |p| p.into());
        assert_eq!(
            p(spec(Some("127.0.0.1:1"), None)),
            Ok(Check::Tcp("127.0.0.1:1".into()))
        );
        assert_eq!(
            p(spec(None, Some("http://127.0.0.1:8080/ping?x=1"))),
            Ok(Check::Http {
                addr: "127.0.0.1:8080".into(),
                path: "/ping?x=1".into()
            })
        );
        assert!(p(spec(None, None)).is_err());
        assert!(p(spec(Some("a:1"), Some("http://a/"))).is_err());
        assert!(p(spec(None, Some("https://a/"))).is_err());
        assert!(p(spec(None, Some("http://a/ HTTP/1.0\r\nX: y"))).is_err());
    }

    #[test]
    fn a_greeting_needs_data_from_the_server() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let check = Check::parse(
            &ReadySpec {
                greeting: true,
                ..spec(Some(&addr), None)
            },
            |p| p.into(),
        )
        .unwrap();
        // The system accepts the connection for a server that does not answer.
        assert!(Check::Tcp(addr).passes());
        assert!(!check.passes());
        let t = std::thread::spawn(move || {
            // The first two connections are from the checks above.
            for _ in 0..3 {
                let (mut s, _) = l.accept().unwrap();
                let _ = s.write_all(b"hello");
            }
        });
        assert!(check.passes());
        t.join().unwrap();
    }

    #[test]
    fn http_status_range() {
        for (answer, ok) in [("200 OK", true), ("404 No", true), ("502 Bad", false)] {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = l.local_addr().unwrap().to_string();
            let t = std::thread::spawn(move || {
                let (mut s, _) = l.accept().unwrap();
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf);
                // One write: the client closes after the status line.
                let text = format!("HTTP/1.1 {answer}\r\n\r\n");
                s.write_all(text.as_bytes()).unwrap();
            });
            let check = Check::Http {
                addr,
                path: "/".into(),
            };
            assert_eq!(check.passes(), ok, "{answer}");
            t.join().unwrap();
        }
    }
}
