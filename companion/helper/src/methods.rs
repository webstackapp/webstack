//! `hosts.*`, `ports.acquire` and `helper.*` (architecture.md 6.2).

#[cfg(unix)]
use crate::client as system;
use crate::hosts;
#[cfg(unix)]
use crate::sockets;
#[cfg(windows)]
use crate::windows as system;
use serde::Serialize;
use serde_json::{Value, json};
use std::io;
#[cfg(unix)]
use std::os::fd::{AsRawFd, OwnedFd};
#[cfg(unix)]
use std::sync::Arc;
use std::sync::Mutex;
use webstack_rpc::{
    ErrorCode, HostsApply, HostsEntry, PortsAcquire, PortsAcquireResult, PortsMode, RpcError,
    method,
};
use webstack_supervisor::methods::{Context, Methods, params};

#[derive(Default)]
pub struct HelperMethods {
    /// One change of the hosts file or the helper at a time.
    change: Mutex<()>,
    /// The router sockets. The companion keeps them for its whole life, so a
    /// restart of the router needs no helper.
    #[cfg(unix)]
    held: Mutex<Vec<Held>>,
}

#[cfg(unix)]
struct Held {
    addr: String,
    port: u16,
    socket: Arc<OwnedFd>,
}

impl Methods for HelperMethods {
    fn names(&self) -> &'static [&'static str] {
        &[
            method::HOSTS_READ,
            method::HOSTS_APPLY,
            method::PORTS_ACQUIRE,
            method::HELPER_STATUS,
            method::HELPER_INSTALL,
            method::HELPER_UNINSTALL,
        ]
    }

    fn call(&self, method: &str, p: Value, cx: &Context) -> Result<Value, RpcError> {
        let ok = json!({ "ok": true });
        match method {
            method::HOSTS_READ => value(hosts::read(&hosts::path()).map_err(hosts_error)?),
            method::HOSTS_APPLY => {
                let p: HostsApply = params(p)?;
                let _one = lock(&self.change);
                apply_hosts(p.entries)?;
                Ok(ok)
            }
            method::PORTS_ACQUIRE => value(self.acquire(params(p)?)?),
            method::HELPER_STATUS => value(system::status()),
            method::HELPER_INSTALL => {
                let _one = lock(&self.change);
                system::install(cx.data.as_deref())?;
                Ok(ok)
            }
            method::HELPER_UNINSTALL => {
                let _one = lock(&self.change);
                system::uninstall(cx.data.as_deref())?;
                // The router gets no sockets of the helper after this.
                #[cfg(unix)]
                lock(&self.held).clear();
                Ok(ok)
            }
            _ => Err(RpcError::new(ErrorCode::MethodNotFound, method, None)),
        }
    }

    #[cfg(unix)]
    fn sockets(&self) -> Vec<Arc<OwnedFd>> {
        lock(&self.held).iter().map(|h| h.socket.clone()).collect()
    }

    #[cfg(target_os = "macos")]
    fn port_program(&self, port: u16) -> Option<(u32, String)> {
        system::port_program(port)
    }
}

/// A panic in another call leaves the data usable.
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn value(v: impl Serialize) -> Result<Value, RpcError> {
    serde_json::to_value(v).map_err(|e| RpcError::new(ErrorCode::Internal, e.to_string(), None))
}

fn hosts_error(e: io::Error) -> RpcError {
    let (code, message) = match e.kind() {
        io::ErrorKind::PermissionDenied => (
            ErrorCode::PermissionDenied,
            "no permission to change the hosts file",
        ),
        io::ErrorKind::InvalidInput => (ErrorCode::InvalidParams, "a hostname is not valid"),
        _ => (ErrorCode::Internal, "cannot read or write the hosts file"),
    };
    RpcError::new(code, message, Some(e.to_string()))
}

/// Windows: the user may write the file after the one-time grant.
#[cfg(windows)]
fn apply_hosts(entries: Vec<HostsEntry>) -> Result<(), RpcError> {
    let path = hosts::path();
    hosts::apply(&path, &entries).map_err(hosts_error)?;
    match hosts::settle(&path, &entries) {
        None => Ok(()),
        Some(host) => Err(RpcError::new(
            ErrorCode::ToolFailed,
            format!("Windows does not find {host}, although the hosts file has it"),
            None,
        )),
    }
}

#[cfg(unix)]
fn apply_hosts(entries: Vec<HostsEntry>) -> Result<(), RpcError> {
    hosts::check(&entries)
        .map_err(|e| hosts_error(io::Error::new(io::ErrorKind::InvalidInput, e)))?;
    // Nothing to do. This also works without the helper.
    let now = hosts::read(&hosts::path()).map_err(hosts_error)?;
    if now.block_ok && now.entries == entries {
        return Ok(());
    }
    system::hosts_set(entries)
}

impl HelperMethods {
    /// Windows needs no rights for these ports.
    #[cfg(windows)]
    fn acquire(&self, _p: PortsAcquire) -> Result<PortsAcquireResult, RpcError> {
        Ok(PortsAcquireResult {
            mode: PortsMode::Direct,
            map: Vec::new(),
        })
    }

    /// Opens the ports that this user cannot open through the helper. If one
    /// port needs it, the result has sockets for both, so the router gets all
    /// its ports in one way.
    #[cfg(unix)]
    fn acquire(&self, p: PortsAcquire) -> Result<PortsAcquireResult, RpcError> {
        if p.http == p.https || p.http == 0 || p.https == 0 {
            let message = "two different ports are necessary";
            return Err(RpcError::new(ErrorCode::InvalidParams, message, None));
        }
        let mut held = lock(&self.held);
        let result = open_ports(&mut held, &p);
        if result.is_err() {
            // The router does not start, and the app waits until both ports are
            // free. A port that stays open here is not free.
            held.clear();
        }
        result
    }
}

#[cfg(unix)]
fn open_ports(held: &mut Vec<Held>, p: &PortsAcquire) -> Result<PortsAcquireResult, RpcError> {
    let wanted = [p.https, p.http];
    held.retain(|h| wanted.contains(&h.port));
    let (mut open, mut denied) = (Vec::new(), Vec::new());
    for port in wanted {
        if held.iter().any(|h| h.port == port) {
            continue;
        }
        match open_port(port)? {
            Some(sockets) => open.extend(sockets),
            None => denied.push(port),
        }
    }
    if held.is_empty() && denied.is_empty() {
        return Ok(PortsAcquireResult {
            mode: PortsMode::Direct,
            map: Vec::new(),
        });
    }
    if let Some(port) = denied.iter().find(|p| !matches!(p, 80 | 443)) {
        let message =
            format!("port {port} needs admin rights, and the helper opens only 80 and 443");
        return Err(RpcError::new(ErrorCode::NotSupported, message, None));
    }
    if !denied.is_empty() {
        open.extend(system::ports_bind(denied)?);
    }
    held.extend(open.into_iter().map(|(addr, port, socket)| Held {
        addr,
        port,
        socket: Arc::new(socket),
    }));
    Ok(PortsAcquireResult {
        mode: PortsMode::Helper,
        map: held
            .iter()
            .map(|h| webstack_rpc::PortSocket {
                fd: h.socket.as_raw_fd(),
                addr: h.addr.clone(),
                port: h.port,
            })
            .collect(),
    })
}

/// Listens on the loopback addresses. `None`: this user may not.
#[cfg(unix)]
fn open_port(port: u16) -> Result<Option<Vec<sockets::Open>>, RpcError> {
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    use std::time::Duration;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let in_use = || {
        let holder = webstack_supervisor::port::check(addr);
        #[cfg(target_os = "macos")]
        let holder = holder.or_ask(|| system::port_program(port));
        RpcError::new(
            ErrorCode::PortInUse,
            format!("port {port} is in use"),
            match (holder.program, holder.pid, holder.user) {
                (Some(program), Some(pid), _) => Some(format!("\"{program}\" (process {pid})")),
                (Some(program), None, _) => Some(format!("\"{program}\"")),
                (None, _, Some(user)) => Some(format!("a program of the user \"{user}\"")),
                (None, _, None) => None,
            },
        )
    };
    // On macOS a bind to 127.0.0.1 works while another program listens on all
    // addresses.
    if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
        return Err(in_use());
    }
    match sockets::bind_loopback(port) {
        Ok(list) => Ok(Some(list)),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => Ok(None),
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => Err(in_use()),
        Err(e) => Err(RpcError::new(
            ErrorCode::Internal,
            format!("cannot open port {port}"),
            Some(e.to_string()),
        )),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, TcpListener};

    #[test]
    fn a_busy_port_leaves_no_port_open() {
        let busy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (addr, port, socket) = sockets::bind_loopback(0).unwrap().remove(0);
        let socket: TcpListener = socket.into();
        let kept = socket.local_addr().unwrap().port();
        assert_eq!(port, 0);
        let methods = HelperMethods::default();
        lock(&methods.held).push(Held {
            addr,
            port: kept,
            socket: Arc::new(socket.into()),
        });
        let http = busy.local_addr().unwrap().port();
        let e = methods
            .acquire(PortsAcquire { http, https: kept })
            .unwrap_err();
        assert_eq!(e.data.code, ErrorCode::PortInUse);
        // A program that a different test starts at this time has a copy of the
        // socket until it runs, so the port can be free a moment later.
        let free = (0..200).any(|_| {
            let bound = TcpListener::bind((Ipv4Addr::LOCALHOST, kept)).is_ok();
            if !bound {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            bound
        });
        assert!(free);
    }
}
