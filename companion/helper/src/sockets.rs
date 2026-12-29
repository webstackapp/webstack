//! Loopback sockets, and how they go from the helper to the companion.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;

/// More than the helper ever sends: two ports, two addresses.
const MAX_FDS: usize = 8;

/// Address, port and listening socket.
pub type Open = (String, u16, OwnedFd);

/// Listens on `127.0.0.1` and, where the system has IPv6, on `::1`.
pub fn bind_loopback(port: u16) -> io::Result<Vec<Open>> {
    let mut out = Vec::new();
    for ip in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        let addr = SocketAddr::new(ip, port);
        match TcpListener::bind(addr) {
            Ok(l) => out.push((ip.to_string(), port, l.into())),
            Err(e)
                if ip.is_ipv6()
                    && matches!(
                        e.raw_os_error(),
                        Some(libc::EADDRNOTAVAIL | libc::EAFNOSUPPORT)
                    ) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}

/// The user at the other end.
pub fn peer_uid(s: &UnixStream) -> io::Result<u32> {
    #[cfg(target_os = "linux")]
    // SAFETY: the struct has the size that is passed.
    unsafe {
        let mut cred: libc::ucred = std::mem::zeroed();
        let mut len = size_of::<libc::ucred>() as libc::socklen_t;
        let r = libc::getsockopt(
            s.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &mut len,
        );
        if r != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(cred.uid)
    }
    #[cfg(not(target_os = "linux"))]
    // SAFETY: both pointers are valid. macOS reads LOCAL_PEERCRED here.
    unsafe {
        let (mut uid, mut gid) = (0, 0);
        if libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(uid)
    }
}

/// Space for the control message. `u64` gives the alignment of `cmsghdr`.
type Control = [u64; 16];

fn message(iov: &mut libc::iovec, control: &mut Control, len: usize) -> libc::msghdr {
    // SAFETY: a zeroed msghdr is valid.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.as_mut_ptr().cast();
    msg.msg_controllen = len as _;
    msg
}

/// Sends `bytes`, with the file descriptors on the first byte.
pub fn send(to: &mut UnixStream, bytes: &[u8], fds: &[RawFd]) -> io::Result<()> {
    assert!(fds.len() <= MAX_FDS && !bytes.is_empty());
    if fds.is_empty() {
        return to.write_all(bytes);
    }
    let mut control: Control = [0; 16];
    let mut iov = libc::iovec {
        iov_base: bytes.as_ptr() as *mut _,
        iov_len: bytes.len(),
    };
    let size = size_of_val(fds) as u32;
    // SAFETY: MAX_FDS descriptors fit in the control buffer.
    let sent = unsafe {
        let msg = message(&mut iov, &mut control, libc::CMSG_SPACE(size) as usize);
        let head = libc::CMSG_FIRSTHDR(&msg);
        (*head).cmsg_level = libc::SOL_SOCKET;
        (*head).cmsg_type = libc::SCM_RIGHTS;
        (*head).cmsg_len = libc::CMSG_LEN(size) as _;
        let data = libc::CMSG_DATA(head).cast::<RawFd>();
        for (i, fd) in fds.iter().enumerate() {
            data.add(i).write_unaligned(*fd);
        }
        libc::sendmsg(to.as_raw_fd(), &msg, 0)
    };
    if sent < 0 {
        return Err(io::Error::last_os_error());
    }
    to.write_all(&bytes[sent as usize..])
}

/// Reads bytes until `buf` is full, and the file descriptors that come with
/// the first byte.
pub fn receive(from: &mut UnixStream, buf: &mut [u8]) -> io::Result<Vec<OwnedFd>> {
    let mut control: Control = [0; 16];
    let mut iov = libc::iovec {
        iov_base: buf.as_mut_ptr().cast(),
        iov_len: buf.len(),
    };
    let mut fds = Vec::new();
    #[cfg(target_os = "linux")]
    let flags = libc::MSG_CMSG_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let flags = 0;
    // SAFETY: the buffers have the sizes that are passed. The kernel made the
    // descriptors for this process, so nothing else owns them.
    let n = unsafe {
        let mut msg = message(&mut iov, &mut control, size_of::<Control>());
        let n = libc::recvmsg(from.as_raw_fd(), &mut msg, flags);
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut head = libc::CMSG_FIRSTHDR(&msg);
        while !head.is_null() {
            if (*head).cmsg_level == libc::SOL_SOCKET && (*head).cmsg_type == libc::SCM_RIGHTS {
                let bytes = (*head).cmsg_len as usize - libc::CMSG_LEN(0) as usize;
                let data = libc::CMSG_DATA(head).cast::<RawFd>();
                for i in 0..bytes / size_of::<RawFd>() {
                    let fd = data.add(i).read_unaligned();
                    #[cfg(not(target_os = "linux"))]
                    libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                    fds.push(OwnedFd::from_raw_fd(fd));
                }
            }
            head = libc::CMSG_NXTHDR(&msg, head);
        }
        n as usize
    };
    if n == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    from.read_exact(&mut buf[n..])?;
    Ok(fds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_sockets() {
        let (mut a, mut b) = UnixStream::pair().unwrap();
        assert_eq!(peer_uid(&a).unwrap(), unsafe { libc::getuid() });
        // Port 0 gives another port for each address.
        let sockets = bind_loopback(0).unwrap();
        let fds: Vec<RawFd> = sockets.iter().map(|(_, _, s)| s.as_raw_fd()).collect();
        send(&mut a, b"hello", &fds).unwrap();
        drop(sockets);
        let mut buf = [0; 5];
        let got = receive(&mut b, &mut buf).unwrap();
        assert_eq!((&buf, got.len()), (b"hello", fds.len()));
        let listener = TcpListener::from(got.into_iter().next().unwrap());
        let addr = listener.local_addr().unwrap();
        assert_eq!(addr.ip(), Ipv4Addr::LOCALHOST);
        std::net::TcpStream::connect(addr).unwrap();
        listener.accept().unwrap();
    }
}
