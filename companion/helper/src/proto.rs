//! Messages between the companion and the root helper (architecture.md 9.2).
//!
//! One request per connection. Frame: 4-byte big-endian length, then JSON.

use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};
use webstack_rpc::HostsEntry;

#[cfg(target_os = "macos")]
pub const SOCKET: &str = "/var/run/dev.webstack.helper.sock";
#[cfg(not(target_os = "macos"))]
pub const SOCKET: &str = "/run/webstack-helper.sock";

/// Room for 1000 hostnames of 253 bytes.
const MAX_FRAME: u32 = 512 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "command", deny_unknown_fields)]
pub enum Request {
    #[serde(rename = "version")]
    Version {},
    #[serde(rename = "hosts.set")]
    HostsSet { entries: Vec<HostsEntry> },
    #[serde(rename = "ports.bind")]
    PortsBind { ports: Vec<u16> },
    #[cfg(target_os = "macos")]
    #[serde(rename = "port.program")]
    PortProgram { port: u16 },
    #[serde(rename = "ca.install")]
    CaInstall { pem: String },
    #[serde(rename = "ca.remove")]
    CaRemove {},
    #[serde(rename = "uninstall")]
    Uninstall {},
}

#[derive(Debug, Serialize, Deserialize)]
pub struct VersionAnswer {
    pub version: String,
    pub uid: u32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PortsAnswer {
    pub map: Vec<PortFd>,
}

/// `fd` is the index in the `SCM_RIGHTS` array.
#[derive(Debug, Serialize, Deserialize)]
pub struct PortFd {
    pub fd: usize,
    pub addr: String,
    pub port: u16,
}

/// Both are null if no program has the port.
#[cfg(target_os = "macos")]
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ProgramAnswer {
    pub pid: Option<u32>,
    pub program: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CaAnswer {
    pub stores: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FaultCode {
    /// The helper belongs to another user.
    Forbidden,
    Invalid,
    PortInUse,
    NotSupported,
    Failed,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Fault {
    pub code: FaultCode,
    pub message: String,
}

impl Fault {
    pub fn new(code: FaultCode, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }
}

/// An answer is the result object, or `{ "error": … }`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Answer {
    Error { error: Fault },
    Ok(serde_json::Value),
}

pub fn read_body(from: &mut impl Read, header: [u8; 4]) -> io::Result<Vec<u8>> {
    let len = u32::from_be_bytes(header);
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the message is too long",
        ));
    }
    let mut body = vec![0; len as usize];
    from.read_exact(&mut body)?;
    Ok(body)
}

pub fn read_frame(from: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut header = [0; 4];
    from.read_exact(&mut header)?;
    read_body(from, header)
}

pub fn frame(message: &impl Serialize) -> io::Result<Vec<u8>> {
    let body = serde_json::to_vec(message)?;
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend(body);
    Ok(out)
}

pub fn write_frame(to: &mut impl Write, message: &impl Serialize) -> io::Result<()> {
    to.write_all(&frame(message)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests() {
        let parse = |s: &str| serde_json::from_str::<Request>(s);
        assert!(matches!(
            parse(r#"{"command":"version"}"#),
            Ok(Request::Version {})
        ));
        assert!(parse(r#"{"command":"ports.bind","ports":[443,80]}"#).is_ok());
        #[cfg(target_os = "macos")]
        assert!(parse(r#"{"command":"port.program","port":80}"#).is_ok());
        for bad in [
            r#"{"command":"run","argv":["sh"]}"#,
            r#"{"command":"version","path":"/etc/passwd"}"#,
            r#"{"command":"ports.bind","ports":[65616]}"#,
            r#"{"command":"hosts.set","entries":[{"host":"a.test","v4":true,"v6":true,"addr":"1.2.3.4"}]}"#,
            r#"{}"#,
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn frames() {
        let bytes = frame(&serde_json::json!({ "a": 1 })).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), br#"{"a":1}"#);
        assert!(read_frame(&mut [0xff; 8].as_slice()).is_err());
        assert!(read_frame(&mut bytes[..6].as_ref()).is_err());
    }
}
