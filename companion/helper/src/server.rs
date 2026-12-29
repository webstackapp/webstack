//! The root service (architecture.md 9.2). It runs as root, so it checks every value.

use crate::proto::{self, Answer, Fault, FaultCode, PortFd, PortsAnswer, Request, VersionAnswer};
use crate::{hosts, setup, sockets};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

/// A client that sends nothing must not block the next one.
const TIMEOUT: Duration = Duration::from_secs(5);

pub fn run(uid: Option<u32>) -> Result<(), String> {
    setup::require_root()?;
    let uid = match uid {
        Some(uid) => uid,
        None => setup::configured_uid()?,
    };
    if uid == 0 {
        return Err("the user must not be root".into());
    }
    let _ = std::fs::remove_file(proto::SOCKET);
    let listener = UnixListener::bind(proto::SOCKET)
        .and_then(|l| {
            // Each user can connect. The service checks who it is.
            std::fs::set_permissions(proto::SOCKET, std::fs::Permissions::from_mode(0o666))?;
            Ok(l)
        })
        .map_err(|e| format!("cannot open {}: {e}", proto::SOCKET))?;
    eprintln!("webstack helper {} for uid {uid}", crate::VERSION);
    let service = Service {
        uid,
        hosts: hosts::path(),
    };
    for stream in listener.incoming() {
        match stream.and_then(|s| service.serve(s)) {
            Ok(Next::Continue) => {}
            Ok(Next::Stop) => return setup::stop_service(),
            Err(e) => {
                eprintln!("connection: {e}");
                // For example, no free file descriptors.
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    Ok(())
}

#[derive(PartialEq, Debug)]
enum Next {
    Continue,
    Stop,
}

struct Service {
    /// The only user that the service accepts.
    uid: u32,
    hosts: PathBuf,
}

type Reply = (Value, Vec<OwnedFd>);

/// Returns when the client has read the answer and closed the connection, or
/// after the read timeout. macOS can break a socket in a message if the sender
/// closes its copy before the receiver has it.
fn wait_closed(s: &mut UnixStream) {
    let _ = s.read(&mut [0]);
}

impl Service {
    fn serve(&self, mut s: UnixStream) -> io::Result<Next> {
        s.set_read_timeout(Some(TIMEOUT))?;
        s.set_write_timeout(Some(TIMEOUT))?;
        let peer = sockets::peer_uid(&s)?;
        // Before the service reads anything.
        if peer != self.uid {
            eprintln!("refused uid {peer}");
            let error = Fault::new(FaultCode::Forbidden, "the helper belongs to another user");
            proto::write_frame(&mut s, &Answer::Error { error })?;
            return Ok(Next::Continue);
        }
        let body = proto::read_frame(&mut s)?;
        let request = serde_json::from_slice::<Request>(&body);
        let stop = matches!(request, Ok(Request::Uninstall {}));
        let result = match request {
            Ok(r) => self.handle(r),
            Err(e) => Err(Fault::new(FaultCode::Invalid, e)),
        };
        match result {
            Ok((value, fds)) => {
                let raw: Vec<RawFd> = fds.iter().map(|f| f.as_raw_fd()).collect();
                let sent = sockets::send(&mut s, &proto::frame(&value)?, &raw);
                if stop {
                    return Ok(Next::Stop);
                }
                sent?;
                if !fds.is_empty() {
                    wait_closed(&mut s);
                }
            }
            Err(error) => {
                eprintln!("{:?}: {}", error.code, error.message);
                proto::write_frame(&mut s, &Answer::Error { error })?;
            }
        }
        // The service keeps no copy of the sockets after this.
        Ok(Next::Continue)
    }

    fn handle(&self, request: Request) -> Result<Reply, Fault> {
        match request {
            Request::Version {} => reply(VersionAnswer {
                version: crate::VERSION.into(),
                uid: self.uid,
            }),
            Request::HostsSet { entries } => {
                hosts::check(&entries).map_err(|e| Fault::new(FaultCode::Invalid, e))?;
                if hosts::apply(&self.hosts, &entries).map_err(failed)? {
                    eprintln!("hosts block: {} names", entries.len());
                }
                done()
            }
            Request::PortsBind { ports } => {
                let ports: BTreeSet<u16> = ports.into_iter().collect();
                if ports.is_empty() || !ports.iter().all(|p| matches!(p, 80 | 443)) {
                    return Err(Fault::new(
                        FaultCode::Invalid,
                        "only ports 80 and 443 are possible",
                    ));
                }
                bind(ports.into_iter())
            }
            #[cfg(target_os = "macos")]
            Request::PortProgram { port } => {
                let (pid, program) = webstack_supervisor::port::holder(port).unzip();
                reply(proto::ProgramAnswer { pid, program })
            }
            #[cfg(target_os = "linux")]
            Request::CaInstall { pem } => {
                let stores = crate::ca::install(&pem)?;
                eprintln!("CA installed: {}", stores.join(", "));
                reply(proto::CaAnswer { stores })
            }
            #[cfg(target_os = "linux")]
            Request::CaRemove {} => {
                crate::ca::remove()?;
                done()
            }
            #[cfg(not(target_os = "linux"))]
            Request::CaInstall { .. } | Request::CaRemove {} => Err(Fault::new(
                FaultCode::NotSupported,
                "the helper changes CA stores only on Linux",
            )),
            Request::Uninstall {} => {
                setup::uninstall().map_err(failed)?;
                done()
            }
        }
    }
}

fn reply(v: impl Serialize) -> Result<Reply, Fault> {
    Ok((serde_json::to_value(v).map_err(failed)?, Vec::new()))
}

fn done() -> Result<Reply, Fault> {
    reply(serde_json::json!({ "ok": true }))
}

pub fn failed(e: impl ToString) -> Fault {
    Fault::new(FaultCode::Failed, e)
}

fn bind(ports: impl Iterator<Item = u16>) -> Result<Reply, Fault> {
    let (mut map, mut fds) = (Vec::new(), Vec::new());
    for port in ports {
        let open = sockets::bind_loopback(port).map_err(|e| {
            let code = match e.kind() {
                io::ErrorKind::AddrInUse => FaultCode::PortInUse,
                _ => FaultCode::Failed,
            };
            Fault::new(code, format!("port {port}: {e}"))
        })?;
        for (addr, port, socket) in open {
            map.push(PortFd {
                fd: fds.len(),
                addr,
                port,
            });
            fds.push(socket);
        }
    }
    let (value, _) = reply(PortsAnswer { map })?;
    Ok((value, fds))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn ask(service: &Service, request: &str) -> (Next, Value) {
        let (mut a, b) = UnixStream::pair().unwrap();
        a.write_all(&(request.len() as u32).to_be_bytes()).unwrap();
        a.write_all(request.as_bytes()).unwrap();
        let next = service.serve(b).unwrap();
        let answer = proto::read_frame(&mut a).unwrap();
        (next, serde_json::from_slice(&answer).unwrap())
    }

    fn service(dir: &tempfile::TempDir, uid: u32) -> Service {
        let hosts = dir.path().join("hosts");
        std::fs::write(&hosts, "127.0.0.1 localhost\n").unwrap();
        Service { uid, hosts }
    }

    #[test]
    fn answers_only_its_user() {
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: plain syscall.
        let me = unsafe { libc::getuid() };
        let set = r#"{"command":"hosts.set","entries":[{"host":"a.test","v4":true,"v6":false}]}"#;

        let other = service(&dir, me + 1);
        let (_, v) = ask(&other, set);
        assert_eq!(v["error"]["code"], "FORBIDDEN");
        let text = || std::fs::read_to_string(&other.hosts).unwrap();
        assert_eq!(text(), "127.0.0.1 localhost\n");

        let mine = service(&dir, me);
        let (next, v) = ask(&mine, r#"{"command":"version"}"#);
        assert_eq!((next, &v["uid"]), (Next::Continue, &me.into()));
        assert_eq!(ask(&mine, set).1["ok"], true);
        assert!(text().ends_with("# BEGIN Webstack\n127.0.0.1 a.test\n# END Webstack\n"));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn names_the_program_of_a_port() {
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: plain syscall.
        let s = service(&dir, unsafe { libc::getuid() });
        let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = busy.local_addr().unwrap().port();
        let request = format!(r#"{{"command":"port.program","port":{port}}}"#);
        assert_eq!(ask(&s, &request).1["pid"], std::process::id());
        drop(busy);
        assert_eq!(ask(&s, &request).1["pid"], Value::Null);
    }

    #[test]
    fn waits_for_the_client() {
        let (a, mut b) = UnixStream::pair().unwrap();
        let client = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(a);
        });
        let start = std::time::Instant::now();
        wait_closed(&mut b);
        assert!(start.elapsed() >= Duration::from_millis(90));
        client.join().unwrap();
    }

    #[test]
    fn refuses_bad_values() {
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: plain syscall.
        let s = service(&dir, unsafe { libc::getuid() });
        for bad in [
            r#"{"command":"ports.bind","ports":[]}"#,
            r#"{"command":"ports.bind","ports":[80,22]}"#,
            r#"{"command":"hosts.set","entries":[{"host":"a\n1.2.3.4 b","v4":true,"v6":true}]}"#,
            r#"{"command":"exec","path":"/bin/sh"}"#,
            "not json",
        ] {
            assert_eq!(ask(&s, bad).1["error"]["code"], "INVALID", "{bad}");
        }
        #[cfg(target_os = "linux")]
        {
            let v = ask(&s, r#"{"command":"ca.install","pem":"x"}"#).1;
            assert_eq!(v["error"]["code"], "INVALID");
        }
    }
}
