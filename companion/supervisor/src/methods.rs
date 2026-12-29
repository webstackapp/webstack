//! Methods that other crates add to the supervisor.
//!
//! The supervisor owns the processes and the JSON-RPC link. Downloads,
//! certificates and helper calls are in their own crates. Each one implements
//! [`Methods`], and the `webstack` crate passes it in [`crate::Options`].

use crate::Msg;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
#[cfg(unix)]
use std::os::fd::OwnedFd;
use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Arc;
use std::sync::mpsc::Sender;
use webstack_rpc::{ErrorCode, RpcError};

pub trait Methods: Send + Sync {
    /// The method names of this crate, for example `cert.issue`.
    fn names(&self) -> &'static [&'static str];

    /// Runs one method. Each call has its own thread, so it can block, and
    /// calls can run at the same time.
    fn call(&self, method: &str, params: Value, cx: &Context) -> Result<Value, RpcError>;

    /// Open sockets for children with `sockets: true`. A child gets each one
    /// with the same number.
    #[cfg(unix)]
    fn sockets(&self) -> Vec<Arc<OwnedFd>> {
        Vec::new()
    }

    /// Process and name of the program that has a port, if the supervisor
    /// cannot see it. macOS shows a socket only to its user and to root.
    fn port_program(&self, _port: u16) -> Option<(u32, String)> {
        None
    }
}

/// What a method can use.
#[derive(Clone)]
pub struct Context {
    /// The data folder.
    pub data: Option<PathBuf>,
    /// The programs of all children at the time of the call.
    pub programs: Vec<PathBuf>,
    tx: Sender<Msg>,
}

impl Context {
    pub(crate) fn new(data: Option<PathBuf>, programs: Vec<PathBuf>, tx: Sender<Msg>) -> Self {
        Self { data, programs, tx }
    }

    /// Sends an event to the core, for example `task.progress`. A method can
    /// return first and send events later from its own thread.
    pub fn event(&self, method: &'static str, params: impl Serialize) {
        let params = serde_json::to_value(params).unwrap_or(Value::Null);
        let _ = self.tx.send(Msg::Event { method, params });
    }
}

/// Reads the params of a method.
pub fn params<T: DeserializeOwned>(v: Value) -> Result<T, RpcError> {
    serde_json::from_value(v).map_err(|e| {
        RpcError::new(
            ErrorCode::InvalidParams,
            "invalid params",
            Some(e.to_string()),
        )
    })
}
