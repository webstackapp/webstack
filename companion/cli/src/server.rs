//! Gives the requests of the command to the core, and its answers back.

use crate::channel::{self, Listener, Stream};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use webstack_rpc::{CliReply, CliRequestEvent, ErrorCode, RpcError, method};
use webstack_supervisor::methods::{Context, Methods, params};

/// A request is a short line.
const MAX: u64 = 64 * 1024;

/// `cli.listen` and `cli.reply`.
#[derive(Default)]
pub struct CliMethods {
    listens: AtomicBool,
    waiting: Arc<Waiting>,
}

#[derive(Default)]
struct Waiting {
    last: AtomicU64,
    replies: Mutex<HashMap<u64, Sender<CliReply>>>,
}

impl Methods for CliMethods {
    fn names(&self) -> &'static [&'static str] {
        &[method::CLI_LISTEN, method::CLI_REPLY]
    }

    fn call(&self, method: &str, p: Value, cx: &Context) -> Result<Value, RpcError> {
        match method {
            method::CLI_LISTEN => self.listen(cx)?,
            method::CLI_REPLY => {
                let reply: CliReply = params(p)?;
                // The command can be gone.
                if let Some(tx) = self.waiting.take(reply.id) {
                    let _ = tx.send(reply);
                }
            }
            _ => return Err(RpcError::new(ErrorCode::MethodNotFound, method, None)),
        }
        Ok(json!({ "ok": true }))
    }
}

impl CliMethods {
    fn listen(&self, cx: &Context) -> Result<(), RpcError> {
        let failed = |why: String| {
            let message = "the webstack command cannot connect to the app";
            RpcError::new(ErrorCode::IoError, message, Some(why))
        };
        if self.listens.swap(true, Ordering::Relaxed) {
            return Ok(());
        }
        let data = cx
            .data
            .as_deref()
            .ok_or_else(|| failed("no data folder".into()));
        let listener = data.and_then(|d| Listener::new(d).map_err(|e| failed(e.to_string())));
        let mut listener =
            listener.inspect_err(|_| self.listens.store(false, Ordering::Relaxed))?;
        let (cx, waiting) = (cx.clone(), self.waiting.clone());
        thread::spawn(move || {
            loop {
                let Ok(stream) = listener.accept() else {
                    // For example, too many open files.
                    thread::sleep(std::time::Duration::from_millis(50));
                    continue;
                };
                let (cx, waiting) = (cx.clone(), waiting.clone());
                thread::spawn(move || waiting.serve(stream, &cx));
            }
        });
        Ok(())
    }
}

impl Waiting {
    fn take(&self, id: u64) -> Option<Sender<CliReply>> {
        let mut replies = self.replies.lock().unwrap_or_else(PoisonError::into_inner);
        replies.remove(&id)
    }

    /// One request for each connection.
    fn serve(&self, mut stream: Stream, cx: &Context) {
        let answer = match read(&mut stream) {
            Ok((method, params)) => self.ask(method, params, cx),
            Err(e) => Err(RpcError::new(ErrorCode::InvalidRequest, e, None)),
        };
        let mut answer = match answer {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": 1, "result": result }),
            Err(error) => json!({ "jsonrpc": "2.0", "id": 1, "error": error }),
        }
        .to_string();
        answer.push('\n');
        if stream.write_all(answer.as_bytes()).is_ok() {
            channel::finish(stream);
        }
    }

    fn ask(&self, method: String, params: Value, cx: &Context) -> Result<Value, RpcError> {
        let id = self.last.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        let mut replies = self.replies.lock().unwrap_or_else(PoisonError::into_inner);
        replies.insert(id, tx);
        drop(replies);
        cx.event(
            method::EV_CLI_REQUEST,
            CliRequestEvent { id, method, params },
        );
        // A start can need minutes. The end of the app also ends this process.
        let reply = rx.recv();
        let gone = || RpcError::new(ErrorCode::Internal, "the app does not answer", None);
        let reply = reply.map_err(|_| gone())?;
        match reply.error {
            Some(error) => Err(error),
            None => Ok(reply.result.unwrap_or(Value::Null)),
        }
    }
}

fn read(stream: &mut Stream) -> Result<(String, Value), &'static str> {
    let mut line = String::new();
    let bad = "the request is not valid";
    BufReader::new(stream.take(MAX))
        .read_line(&mut line)
        .map_err(|_| bad)?;
    let mut request: Value = serde_json::from_str(&line).map_err(|_| bad)?;
    let method = request["method"].as_str().ok_or(bad)?.to_owned();
    Ok((method, request["params"].take()))
}
