//! Supervisor role (architecture.md 4).
//!
//! It reads JSON-RPC requests on stdin, one per line, and writes responses
//! and events on stdout. When stdin closes, it stops every child, kills what
//! is left after the stop timeout, and exits.
//!
//! One main loop owns all state. Other threads (stdin, waiters, output
//! readers, timers, ready checks) only send messages to it.

/// Writes a line to the log of the companion. The core reads it from stderr.
/// `eprintln!` would panic if the core is gone, and then no child stops.
macro_rules! log_line {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

#[cfg(windows)]
pub mod access;
#[cfg(windows)]
pub mod elevate;
pub mod guard;
#[cfg(windows)]
pub mod limited;
mod log;
pub mod methods;
mod platform;
pub mod port;
mod ready;
#[cfg(windows)]
pub mod session;
mod state;

use log::{Output, RotatingLog};
use methods::{Context, Methods};
use platform::{Exit, Launch, Proc, Stdin};
use ready::Check;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};
use webstack_rpc::{
    ChildInfo, ErrorCode, HelloParams, HelloResult, Leftovers, LeftoversResult, Notification,
    OutputStream, PortCheck, ProcId, ProcListResult, ProcOutputEvent, ProcRun, ProcRunResult,
    ProcStart, ProcStartResult, ProcState, ProcStateEvent, ProcStop, ProcStopResult, ReloadSpec,
    Request, Response, RestartPolicy, RestartSpec, RpcError, StopMethod, StopSpec, method,
};

/// The last supervisor needs at most its stop timeout, and some time to end.
const LAST_RUN_LIMIT: Duration = Duration::from_secs(17);
/// Time for leftovers of the last run to stop before they are killed.
const LEFTOVER_GRACE: Duration = Duration::from_secs(5);
/// A child that ran this long is healthy, so its restart count starts again.
const HEALTHY_AFTER: Duration = Duration::from_secs(60);
/// How often adopted grandchildren are reaped while children exist.
const REAP_EVERY: Duration = Duration::from_secs(10);
/// How long the end of a child waits for its last output. A process that left
/// the group can keep the output open.
const OUTPUT_LIMIT: Duration = Duration::from_secs(1);
/// Time between two tries of a ready check.
const READY_STEP: Duration = Duration::from_millis(50);
/// The same, after the time limit of the check.
const READY_STEP_LATE: Duration = Duration::from_millis(500);

/// Messages to the main loop. Only the main loop writes to stdout.
enum Msg {
    Line(String),
    StdinClosed,
    /// The system or the user asks the supervisor to end.
    #[cfg(unix)]
    Signal,
    /// The Windows session ends when the channel gets a value.
    #[cfg(windows)]
    SessionEnd(Sender<()>),
    /// The session ended some time ago, but this process still runs.
    #[cfg(windows)]
    SessionOver,
    /// The process of a child has ended. `Exited` follows after its last output.
    Ended {
        id: String,
        pid: u32,
    },
    Exited {
        id: String,
        pid: u32,
        exit: Exit,
    },
    KillCheck {
        id: String,
        pid: u32,
    },
    Ready {
        id: String,
        pid: u32,
        ok: bool,
    },
    /// The wait before a restart is over. `run` tells an old timer from a new one.
    Restart {
        id: String,
        run: u64,
    },
    /// A `proc.run` command has ended.
    RunDone {
        run: u64,
        result: ProcRunResult,
    },
    RunTimeout {
        run: u64,
    },
    /// The result of a method that ran on another thread.
    Reply {
        id: Value,
        result: Result<Value, RpcError>,
    },
    /// An event from a method that runs on another thread.
    Event {
        method: &'static str,
        params: Value,
    },
    Output {
        id: String,
        stream: OutputStream,
        data: String,
        in_flight: Arc<AtomicUsize>,
    },
}

struct Child {
    group: String,
    launch: Launch,
    stop: StopSpec,
    reload: Option<ReloadSpec>,
    restart: RestartSpec,
    ready: Option<(Check, Duration)>,
    /// The ready check of the current process ends when this is dropped.
    watched: Option<Arc<()>>,
    output: Output,
    /// `None` while the child waits for a restart.
    proc: Option<Proc>,
    entry: Option<state::Entry>,
    /// The current or the last pid.
    pid: u32,
    state: ProcState,
    started: Instant,
    retries: u32,
    /// Counts the starts of this child.
    run: u64,
    /// Ids of `proc.restart` requests that wait for the new start.
    restart_replies: Vec<Value>,
    /// The child starts again after its stop (`proc.restart`).
    start_again: bool,
    /// The child gets the sockets of the router.
    #[cfg_attr(not(unix), allow(dead_code))]
    sockets: bool,
}

/// A `proc.run` command that has not ended.
struct Run {
    proc: Proc,
    reply: Option<Value>,
    timed_out: bool,
}

pub struct Options {
    /// Data folder. Relative paths in `proc.start` resolve against it.
    pub data: Option<PathBuf>,
    /// Methods of other crates (catalog, certificates, helper).
    pub methods: Vec<Arc<dyn Methods>>,
}

struct Supervisor<W: Write> {
    methods: Vec<Arc<dyn Methods>>,
    out: W,
    tx: Sender<Msg>,
    data: Option<PathBuf>,
    children: BTreeMap<String, Child>,
    runs: BTreeMap<u64, Run>,
    next_run: u64,
    /// Messages for a later time. A thread for each one could reach the limit of the system.
    timers: Vec<(Instant, Msg)>,
    shutting_down: bool,
    /// Id of a `shutdown` request to answer when all children have exited.
    shutdown_reply: Option<Value>,
    /// Gets a value when all children have exited.
    session: Option<Sender<()>>,
    /// The session ends, or the system asked this process to end.
    session_ends: bool,
    /// The session ends, and Windows ends this process.
    waits_for_end: bool,
}

/// Waits for the last supervisor of a data folder, and stops what it left.
pub fn end_last_run(data: &Path) {
    state::wait_for_last_run(data, LAST_RUN_LIMIT);
    state::stop_leftovers(data, LEFTOVER_GRACE);
}

/// Runs the supervisor on the process stdin/stdout. Returns the exit code.
pub fn run(opts: Options) -> i32 {
    platform::init();
    // Before anything starts, so old children cannot hold ports or data.
    if let Some(data) = &opts.data {
        end_last_run(data);
        state::write(data, Vec::new());
    }
    let (tx, rx) = mpsc::channel();
    #[cfg(windows)]
    session::watch(tx.clone());
    #[cfg(unix)]
    {
        let tx = tx.clone();
        thread::spawn(move || {
            platform::wait_for_signal();
            let _ = tx.send(Msg::Signal);
        });
    }
    let reader_tx = tx.clone();
    thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(l) => {
                    if reader_tx.send(Msg::Line(l)).is_err() {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = reader_tx.send(Msg::StdinClosed);
    });
    let stdout = std::io::stdout();
    let mut sup = Supervisor {
        out: stdout.lock(),
        tx,
        data: opts.data,
        methods: opts.methods,
        children: BTreeMap::new(),
        runs: BTreeMap::new(),
        next_run: 1,
        timers: Vec::new(),
        shutting_down: false,
        shutdown_reply: None,
        session: None,
        session_ends: false,
        waits_for_end: false,
    };
    sup.main_loop(rx)
}

fn state_event(id: &str, state: ProcState, pid: Option<u32>) -> ProcStateEvent {
    ProcStateEvent {
        id: id.to_string(),
        state,
        pid,
        exit_code: None,
        signal: None,
        detail: None,
    }
}

impl<W: Write> Supervisor<W> {
    fn main_loop(&mut self, rx: Receiver<Msg>) -> i32 {
        loop {
            match self.next_msg(&rx) {
                Ok(msg) => self.on_msg(msg),
                Err(RecvTimeoutError::Timeout) => self.reap_orphans(),
                Err(RecvTimeoutError::Disconnected) => return 0,
            }
            if self.shutting_down && self.children.is_empty() && self.runs.is_empty() {
                if self.session_ends {
                    self.session_ends = false;
                    self.end_line("all children have stopped");
                }
                if let Some(done) = self.session.take() {
                    let _ = done.send(());
                }
                if self.waits_for_end {
                    continue;
                }
                if let Some(id) = self.shutdown_reply.take() {
                    self.send(&Response::ok(id, serde_json::json!({ "ok": true })));
                }
                return 0;
            }
        }
    }

    /// The next timer that is over, or the next message.
    fn next_msg(&mut self, rx: &Receiver<Msg>) -> Result<Msg, RecvTimeoutError> {
        let timers = self.timers.iter().map(|(at, _)| *at).enumerate();
        let first = timers.min_by_key(|(_, at)| *at);
        let now = Instant::now();
        if let Some((i, at)) = first
            && at <= now
        {
            return Ok(self.timers.swap_remove(i).1);
        }
        let idle = self.children.is_empty() && self.runs.is_empty();
        let reap = (!idle).then_some(REAP_EVERY);
        match first.map(|(_, at)| at - now).into_iter().chain(reap).min() {
            Some(wait) => rx.recv_timeout(wait),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        }
    }

    fn on_msg(&mut self, msg: Msg) {
        match msg {
            Msg::Line(line) => self.on_line(&line),
            Msg::StdinClosed => {
                log_line!("supervisor: stdin closed, stopping all children");
                self.waits_for_end = false;
                self.begin_shutdown();
            }
            #[cfg(unix)]
            Msg::Signal => {
                self.end_line("asked to end, stopping all children");
                self.event_session_end();
                self.begin_shutdown();
            }
            #[cfg(windows)]
            Msg::SessionEnd(done) => self.on_session_end(done),
            #[cfg(windows)]
            Msg::SessionOver => self.waits_for_end = false,
            Msg::Ended { id, pid } => self.kill_rest(&id, pid),
            Msg::Exited { id, pid, exit } => self.on_exit(id, pid, exit),
            Msg::KillCheck { id, pid } => {
                if let Some(c) = self.children.get(&id)
                    && c.pid == pid
                    && let Some(proc) = &c.proc
                {
                    log_line!("supervisor: {id} did not stop in time, killing");
                    proc.kill();
                }
            }
            Msg::Ready { id, pid, ok } => self.on_ready(id, pid, ok),
            Msg::Restart { id, run } => {
                if self
                    .children
                    .get(&id)
                    .is_some_and(|c| c.run == run && c.state == ProcState::Backoff)
                {
                    self.start_again(&id);
                }
            }
            Msg::RunDone { run, mut result } => {
                let of_run = |m: &Msg| matches!(m, Msg::RunTimeout { run: r } if *r == run);
                self.timers.retain(|(_, m)| !of_run(m));
                if let Some(r) = self.runs.remove(&run) {
                    result.timed_out = r.timed_out;
                    if let Some(id) = r.reply {
                        self.send(&Response::ok(id, result));
                    }
                }
            }
            Msg::RunTimeout { run } => {
                if let Some(r) = self.runs.get_mut(&run) {
                    r.timed_out = true;
                    r.proc.kill();
                }
            }
            Msg::Reply { id, result } => match result {
                Ok(v) => self.send(&Response::ok(id, v)),
                Err(e) => self.send(&Response::err(id, e)),
            },
            Msg::Event { method, params } => self.send(&Notification::new(method, params)),
            Msg::Output {
                id,
                stream,
                data,
                in_flight,
            } => {
                self.send(&Notification::new(
                    method::EV_PROC_OUTPUT,
                    ProcOutputEvent { id, stream, data },
                ));
                in_flight.fetch_sub(1, Ordering::Relaxed);
            }
        }
    }

    fn reap_orphans(&self) {
        platform::reap_orphans(|pid| {
            self.children.values().any(|c| c.pid == pid)
                || self.runs.values().any(|r| r.proc.pid() == pid)
        });
    }

    fn send(&mut self, msg: &impl serde::Serialize) {
        // A closed stdout means the core is gone; stdin closes next.
        if let Ok(s) = serde_json::to_string(msg) {
            let _ = writeln!(self.out, "{s}");
            let _ = self.out.flush();
        }
    }

    fn event_state(&mut self, ev: ProcStateEvent) {
        self.send(&Notification::new(method::EV_PROC_STATE, ev));
    }

    /// Writes to the log of the app. The core cannot do it, because it can end
    /// before the companion.
    fn end_line(&self, text: &str) {
        let line = format!("companion: supervisor: {text}");
        let done = self.data.as_deref().map(|d| log::app_line(d, &line));
        if !matches!(done, Some(Ok(()))) {
            log_line!("supervisor: {text}");
        }
    }

    /// Before the first child stops, so the core knows the reason.
    fn event_session_end(&mut self) {
        self.session_ends = true;
        let params = serde_json::json!({});
        self.send(&Notification::new(method::EV_SESSION_END, params));
    }

    fn on_line(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        let req: Request = match serde_json::from_str(line) {
            Ok(r) => r,
            Err(e) => {
                let err = RpcError::new(ErrorCode::ParseError, "parse error", Some(e.to_string()));
                self.send(&Response::err(Value::Null, err));
                return;
            }
        };
        let id = req.id.clone();
        let result = if req.jsonrpc != "2.0" {
            Err(RpcError::new(
                ErrorCode::InvalidRequest,
                "jsonrpc must be \"2.0\"",
                None,
            ))
        } else {
            self.dispatch(&req)
        };
        // Notifications (no id) get no response.
        let Some(id) = id else { return };
        match result {
            Ok(Some(v)) => self.send(&Response::ok(id, v)),
            Ok(None) => {} // answered later (proc.restart, proc.run, ...)
            Err(e) => self.send(&Response::err(id, e)),
        }
    }

    fn dispatch(&mut self, req: &Request) -> Result<Option<Value>, RpcError> {
        let params = &req.params;
        let to_value = |v: &dyn erased::Ser| Ok(Some(v.to_json()));
        match req.method.as_str() {
            method::HELLO => {
                let p: HelloParams = methods::params(params.clone())?;
                if p.protocol != webstack_rpc::PROTOCOL {
                    return Err(RpcError::new(
                        ErrorCode::ProtocolMismatch,
                        "protocol mismatch",
                        Some(format!(
                            "core {} companion {}",
                            p.protocol,
                            webstack_rpc::PROTOCOL
                        )),
                    ));
                }
                to_value(&HelloResult {
                    protocol: webstack_rpc::PROTOCOL,
                    companion_version: env!("CARGO_PKG_VERSION").to_string(),
                    platform: std::env::consts::OS.to_string(),
                    pid: std::process::id(),
                })
            }
            method::PROC_START => {
                let p: ProcStart = methods::params(params.clone())?;
                let pid = self.start(p)?;
                to_value(&ProcStartResult { pid })
            }
            method::PROC_STOP => {
                let p: ProcStop = methods::params(params.clone())?;
                let stopping = self.stop(&p)?;
                to_value(&ProcStopResult { ok: true, stopping })
            }
            method::PROC_RESTART => {
                let p: ProcId = methods::params(params.clone())?;
                self.restart(&p.id, req.id.clone())?;
                Ok(None)
            }
            method::PROC_RELOAD => {
                let p: ProcId = methods::params(params.clone())?;
                self.reload(&p.id)?;
                Ok(Some(serde_json::json!({ "ok": true })))
            }
            method::PROC_RUN => {
                let p: ProcRun = methods::params(params.clone())?;
                self.run_command(p, req.id.clone())?;
                Ok(None)
            }
            method::PORT_CHECK => {
                let p: PortCheck = methods::params(params.clone())?;
                let host = p.host.parse().map_err(|_| {
                    RpcError::new(ErrorCode::InvalidParams, "host is not an IP address", None)
                })?;
                // The search for the program can take a moment.
                if let Some(id) = req.id.clone() {
                    let tx = self.tx.clone();
                    let methods = self.methods.clone();
                    thread::spawn(move || {
                        let addr = std::net::SocketAddr::new(host, p.port);
                        let result = port::check(addr)
                            .or_ask(|| methods.iter().find_map(|m| m.port_program(p.port)));
                        let result = Ok(serde_json::to_value(result).unwrap_or(Value::Null));
                        let _ = tx.send(Msg::Reply { id, result });
                    });
                }
                Ok(None)
            }
            method::PROC_SUBSCRIBE | method::PROC_UNSUBSCRIBE => {
                let p: ProcId = methods::params(params.clone())?;
                self.child(&p.id)?
                    .output
                    .subscribed
                    .store(req.method == method::PROC_SUBSCRIBE, Ordering::Relaxed);
                Ok(Some(serde_json::json!({ "ok": true })))
            }
            method::PROC_LIST => {
                let children = self
                    .children
                    .iter()
                    .map(|(id, c)| ChildInfo {
                        id: id.clone(),
                        group: c.group.clone(),
                        pid: c.pid,
                        state: c.state,
                        retries: c.retries,
                        uptime_ms: c.started.elapsed().as_millis() as u64,
                    })
                    .collect();
                to_value(&ProcListResult { children })
            }
            method::PROC_LEFTOVERS | method::PROC_STOP_LEFTOVERS => {
                let p: Leftovers = methods::params(params.clone())?;
                let programs: Vec<PathBuf> = p.programs.into_iter().map(Into::into).collect();
                if let (Some(id), Some(data)) = (req.id.clone(), self.data.clone()) {
                    let (entries, tx) = (self.entries(), self.tx.clone());
                    let stop = req.method == method::PROC_STOP_LEFTOVERS;
                    thread::spawn(move || {
                        let processes = if stop {
                            state::stop_strays(&data, &entries, &programs, LEFTOVER_GRACE)
                        } else {
                            state::strays(&data, &entries, &programs)
                        };
                        let result = LeftoversResult { processes };
                        let result = Ok(serde_json::to_value(result).unwrap_or(Value::Null));
                        let _ = tx.send(Msg::Reply { id, result });
                    });
                    return Ok(None);
                }
                to_value(&LeftoversResult::default())
            }
            method::SHUTDOWN => {
                self.shutdown_reply = req.id.clone();
                self.begin_shutdown();
                Ok(None)
            }
            other if let Some(m) = self.methods.iter().find(|m| m.names().contains(&other)) => {
                let (m, tx) = (m.clone(), self.tx.clone());
                let (name, args, id) = (req.method.clone(), req.params.clone(), req.id.clone());
                let programs = self.children.values().map(|c| c.launch.program.clone());
                let cx = Context::new(self.data.clone(), programs.collect(), tx.clone());
                thread::spawn(move || {
                    // A panic must not leave the core without a response.
                    let call = std::panic::AssertUnwindSafe(|| m.call(&name, args, &cx));
                    let result = std::panic::catch_unwind(call).unwrap_or_else(|_| {
                        Err(RpcError::new(
                            ErrorCode::Internal,
                            format!("{name} stopped because of a defect"),
                            None,
                        ))
                    });
                    if let Some(id) = id {
                        let _ = tx.send(Msg::Reply { id, result });
                    }
                });
                Ok(None)
            }
            other => Err(RpcError::new(
                ErrorCode::MethodNotFound,
                format!("unknown method: {other}"),
                None,
            )),
        }
    }

    fn resolve(&self, p: &str) -> PathBuf {
        let path = PathBuf::from(p);
        match (&self.data, path.is_relative() && p.contains(['/', '\\'])) {
            (Some(d), true) => d.join(path),
            _ => path,
        }
    }

    fn child(&self, id: &str) -> Result<&Child, RpcError> {
        self.children
            .get(id)
            .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("no child {id}"), None))
    }

    fn start(&mut self, p: ProcStart) -> Result<u32, RpcError> {
        let invalid = |m: &str| RpcError::new(ErrorCode::InvalidParams, m, None);
        if self.shutting_down {
            return Err(RpcError::new(
                ErrorCode::ShuttingDown,
                "supervisor is shutting down",
                None,
            ));
        }
        if self.children.contains_key(&p.id) {
            return Err(RpcError::new(
                ErrorCode::AlreadyRunning,
                format!("{} is already running", p.id),
                None,
            ));
        }
        let (program, args) = match (p.argv.split_first(), &p.shell) {
            (Some((prog, args)), None) => (self.resolve(prog), args.to_vec()),
            (None, Some(line)) => platform::shell(line),
            _ => return Err(invalid("give argv or shell")),
        };
        if p.limited && p.shell.is_some() {
            return Err(invalid("limited needs argv"));
        }
        for method in std::iter::once(p.stop.method).chain(p.reload.iter().map(|r| r.method)) {
            let supported = match method {
                StopMethod::Signal => cfg!(unix),
                StopMethod::Event => cfg!(windows),
                StopMethod::Command | StopMethod::Terminate => true,
            };
            if !supported {
                return Err(RpcError::new(
                    ErrorCode::NotSupported,
                    format!("method {method:?} is not available on this platform"),
                    None,
                ));
            }
        }
        let mut stop = p.stop;
        match stop.method {
            StopMethod::Command => {
                let Some(prog) = stop.argv.first_mut() else {
                    return Err(invalid("stop.argv is empty"));
                };
                *prog = self.resolve(prog).to_string_lossy().into_owned();
            }
            StopMethod::Event if stop.event.is_none() => {
                return Err(invalid("stop.event is missing"));
            }
            _ => {}
        }
        let mut reload = p.reload;
        if let Some(r) = &mut reload {
            let complete = match r.method {
                StopMethod::Signal => r.signal.is_some(),
                StopMethod::Command => !r.argv.is_empty(),
                StopMethod::Event => r.event.is_some(),
                StopMethod::Terminate => false,
            };
            if !complete {
                return Err(invalid("reload is not complete"));
            }
            if let Some(prog) = r.argv.first_mut() {
                *prog = self.resolve(prog).to_string_lossy().into_owned();
            }
        }
        #[cfg(unix)]
        for name in stop
            .signal
            .iter()
            .chain(reload.iter().filter_map(|r| r.signal.as_ref()))
        {
            if platform::signal_number(name).is_none() {
                return Err(invalid(&format!("unknown signal {name}")));
            }
        }
        let ready = match &p.ready {
            Some(spec) => Some((
                Check::parse(spec, |path| self.in_data(path)).map_err(invalid)?,
                Duration::from_millis(spec.timeout_ms),
            )),
            None => None,
        };
        let open_log = |file: Option<&String>| -> Result<Option<RotatingLog>, RpcError> {
            let (Some(file), Some(spec)) = (file, &p.log) else {
                return Ok(None);
            };
            RotatingLog::open(self.in_data(file), spec)
                .map(Some)
                .map_err(|e| {
                    RpcError::new(
                        ErrorCode::SpawnFailed,
                        format!("cannot open the log file {file}"),
                        Some(e.to_string()),
                    )
                })
        };
        let output = Output::new(
            open_log(p.log.as_ref().map(|l| &l.file))?,
            open_log(p.log.as_ref().and_then(|l| l.stderr_file.as_ref()))?,
        );
        let name = program.display().to_string();
        let launch = Launch {
            program,
            args,
            cwd: p.cwd.as_deref().map(|cwd| self.in_data(cwd)),
            env: p.env,
            env_clear: p.env_clear,
            shell: p.shell.is_some(),
            #[cfg(windows)]
            limited: p.limited,
            stdin: if p.open_stdin {
                Stdin::Open
            } else {
                Stdin::Empty
            },
            stop: stop.clone(),
            #[cfg(unix)]
            sockets: Vec::new(),
        };
        let mut child = Child {
            group: p.group,
            launch,
            stop,
            reload,
            restart: p.restart,
            ready,
            watched: None,
            output,
            proc: None,
            entry: None,
            pid: 0,
            state: ProcState::Starting,
            started: Instant::now(),
            retries: 0,
            run: 0,
            restart_replies: Vec::new(),
            start_again: false,
            sockets: p.sockets,
        };
        self.launch(&p.id, &mut child)
            .map_err(|e| spawn_error(&name, &name, &e))?;
        let pid = child.pid;
        self.children.insert(p.id, child);
        self.write_state();
        Ok(pid)
    }

    /// Resolves a path against the data folder.
    fn in_data(&self, p: &str) -> PathBuf {
        self.data
            .as_ref()
            .map(|d| d.join(p))
            .unwrap_or_else(|| p.into())
    }

    /// Starts the process of a child, on the first start and on a restart.
    fn launch(&mut self, id: &str, c: &mut Child) -> std::io::Result<()> {
        #[cfg(unix)]
        if c.sockets {
            c.launch.sockets = self.methods.iter().flat_map(|m| m.sockets()).collect();
        }
        let spawned = Proc::spawn(c.launch.clone())?;
        let pid = spawned.proc.pid();
        // Each reader has a sender, so the channel closes at the end of the output.
        let (reads, output_end) = mpsc::channel();
        if let Some(out) = spawned.stdout {
            c.output
                .pump(id, OutputStream::Stdout, out, &self.tx, reads.clone());
        }
        if let Some(err) = spawned.stderr {
            c.output
                .pump(id, OutputStream::Stderr, err, &self.tx, reads.clone());
        }
        drop(reads);
        let (tx, wait_id) = (self.tx.clone(), id.to_string());
        thread::spawn(move || {
            let exit = spawned.waiter.wait();
            let _ = tx.send(Msg::Ended {
                id: wait_id.clone(),
                pid,
            });
            // The core reads the log at the end of a command.
            let _ = output_end.recv_timeout(OUTPUT_LIMIT);
            let _ = tx.send(Msg::Exited {
                id: wait_id,
                pid,
                exit,
            });
        });
        c.entry = platform::proc_info(pid).map(|info| state::Entry {
            id: id.to_string(),
            pid,
            start_time: info.start_time,
            exe: info.exe,
            guard_pid: spawned.proc.guard_pid(),
            job_pids: Vec::new(),
        });
        c.proc = Some(spawned.proc);
        c.pid = pid;
        c.started = Instant::now();
        c.run += 1;
        c.state = match &c.ready {
            Some((check, timeout)) => {
                c.watched = Some(self.watch_ready(id, pid, check.clone(), *timeout));
                ProcState::Starting
            }
            None => ProcState::Running,
        };
        self.event_state(state_event(id, c.state, Some(pid)));
        Ok(())
    }

    /// Reports when the check passes. After the time limit it reports that the
    /// child is not ready, and continues: the first start of a new program can
    /// be slow, for example while a virus scanner reads it.
    fn watch_ready(&self, id: &str, pid: u32, check: Check, timeout: Duration) -> Arc<()> {
        let (tx, id) = (self.tx.clone(), id.to_string());
        let watched = Arc::new(());
        let alive = Arc::downgrade(&watched);
        thread::spawn(move || {
            let send = |ok| {
                let id = id.clone();
                let _ = tx.send(Msg::Ready { id, pid, ok });
            };
            let end = Instant::now() + timeout;
            let mut late = false;
            while alive.strong_count() > 0 {
                if check.passes() {
                    return send(true);
                }
                if !late && Instant::now() >= end {
                    late = true;
                    send(false);
                }
                thread::sleep(if late { READY_STEP_LATE } else { READY_STEP });
            }
        });
        watched
    }

    fn on_ready(&mut self, id: String, pid: u32, ok: bool) {
        let Some(c) = self.children.get_mut(&id) else {
            return;
        };
        let waits = match c.state {
            ProcState::Starting => true,
            // It was not ready at the time limit.
            ProcState::Running => ok,
            _ => false,
        };
        if c.pid != pid || !waits {
            return;
        }
        c.state = if ok {
            ProcState::Ready
        } else {
            ProcState::Running
        };
        let mut ev = state_event(&id, c.state, Some(pid));
        if !ok {
            let ms = c.ready.as_ref().map_or(0, |(_, t)| t.as_millis());
            ev.detail = Some(format!("not ready after {ms} ms"));
        }
        self.event_state(ev);
    }

    fn reload(&self, id: &str) -> Result<(), RpcError> {
        let c = self.child(id)?;
        let Some(spec) = &c.reload else {
            return Err(RpcError::new(
                ErrorCode::NotSupported,
                format!("{id} has no reload method"),
                None,
            ));
        };
        if c.proc.as_ref().is_some_and(|p| p.reload(spec)) {
            Ok(())
        } else {
            Err(RpcError::new(
                ErrorCode::NotFound,
                format!("{id} does not run"),
                None,
            ))
        }
    }

    /// Starts a `proc.run` command. The reply comes when it has ended.
    fn run_command(&mut self, p: ProcRun, reply: Option<Value>) -> Result<(), RpcError> {
        if self.shutting_down {
            return Err(RpcError::new(
                ErrorCode::ShuttingDown,
                "supervisor is shutting down",
                None,
            ));
        }
        let Some((prog, args)) = p.argv.split_first() else {
            return Err(RpcError::new(
                ErrorCode::InvalidParams,
                "argv is empty",
                None,
            ));
        };
        let spawned = Proc::spawn(Launch {
            program: self.resolve(prog),
            args: args.to_vec(),
            cwd: p.cwd.as_deref().map(|cwd| self.in_data(cwd)),
            env: p.env,
            env_clear: p.env_clear,
            shell: false,
            #[cfg(windows)]
            limited: false,
            stdin: p
                .stdin
                .map_or(Stdin::Empty, |file| Stdin::File(self.in_data(&file))),
            stop: StopSpec::default(),
            #[cfg(unix)]
            sockets: Vec::new(),
        })
        .map_err(|e| spawn_error(prog, prog, &e))?;
        let run = self.next_run;
        self.next_run += 1;
        let (out, err, waiter) = (spawned.stdout, spawned.stderr, spawned.waiter);
        let stdout = thread::spawn(move || log::capture(out));
        let stderr = thread::spawn(move || log::capture(err));
        let tx = self.tx.clone();
        thread::spawn(move || {
            let exit = waiter.wait();
            let result = ProcRunResult {
                exit_code: exit.code,
                stdout: stdout.join().unwrap_or_default(),
                stderr: stderr.join().unwrap_or_default(),
                timed_out: false,
            };
            let _ = tx.send(Msg::RunDone { run, result });
        });
        let end = Instant::now() + Duration::from_millis(p.timeout_ms);
        self.timers.push((end, Msg::RunTimeout { run }));
        self.runs.insert(
            run,
            Run {
                proc: spawned.proc,
                reply,
                timed_out: false,
            },
        );
        Ok(())
    }

    fn restart(&mut self, id: &str, reply: Option<Value>) -> Result<(), RpcError> {
        if self.shutting_down {
            return Err(RpcError::new(
                ErrorCode::ShuttingDown,
                "supervisor is shutting down",
                None,
            ));
        }
        self.child(id)?;
        if let Some(c) = self.children.get_mut(id) {
            c.restart_replies.extend(reply);
            c.retries = 0;
            c.start_again = true;
            if c.proc.is_some() {
                self.stop_process(id, None);
            } else {
                self.start_again(id);
            }
        }
        Ok(())
    }

    /// Starts a child again, after a wait or for `proc.restart`.
    fn start_again(&mut self, id: &str) {
        let Some(mut c) = self.children.remove(id) else {
            return;
        };
        c.start_again = false;
        let replies = std::mem::take(&mut c.restart_replies);
        match self.launch(id, &mut c) {
            Ok(()) => {
                let pid = c.pid;
                self.children.insert(id.to_string(), c);
                for reply in replies {
                    self.send(&Response::ok(reply, ProcStartResult { pid }));
                }
            }
            Err(e) => {
                let err = spawn_error(id, &c.launch.program.display().to_string(), &e);
                let mut ev = state_event(id, ProcState::Failed, None);
                ev.detail = Some(match err.data.code {
                    ErrorCode::ProgramBlocked => err.message.clone(),
                    _ => e.to_string(),
                });
                self.event_state(ev);
                self.refuse(replies, err);
            }
        }
        self.write_state();
    }

    fn refuse(&mut self, replies: Vec<Value>, err: RpcError) {
        for reply in replies {
            self.send(&Response::err(reply, err.clone()));
        }
    }

    fn write_state(&self) {
        let Some(data) = &self.data else { return };
        state::write(data, self.entries());
    }

    fn entries(&self) -> Vec<state::Entry> {
        self.children
            .values()
            .filter_map(|c| {
                let mut e = c.entry.clone()?;
                e.job_pids = c.proc.as_ref()?.job_pids();
                Some(e)
            })
            .collect()
    }

    fn stop(&mut self, p: &ProcStop) -> Result<Vec<String>, RpcError> {
        let ids: Vec<String> = match (&p.id, &p.group) {
            (Some(id), _) => {
                if !self.children.contains_key(id) {
                    return Err(RpcError::new(
                        ErrorCode::NotFound,
                        format!("no child {id}"),
                        None,
                    ));
                }
                vec![id.clone()]
            }
            (None, Some(g)) => self
                .children
                .iter()
                .filter(|(_, c)| &c.group == g)
                .map(|(i, _)| i.clone())
                .collect(),
            (None, None) => {
                return Err(RpcError::new(
                    ErrorCode::InvalidParams,
                    "give id or group",
                    None,
                ));
            }
        };
        for id in &ids {
            self.stop_one(id, p.timeout_ms);
        }
        Ok(ids)
    }

    /// Stops a child for good.
    fn stop_one(&mut self, id: &str, timeout_ms: Option<u64>) {
        let Some(c) = self.children.get_mut(id) else {
            return;
        };
        c.start_again = false;
        let replies = std::mem::take(&mut c.restart_replies);
        let (waiting, pid) = (c.proc.is_none(), c.pid);
        if waiting {
            // It waits for a restart, so there is no process to stop.
            self.children.remove(id);
            self.event_state(state_event(id, ProcState::Exited, Some(pid)));
        } else {
            self.stop_process(id, timeout_ms);
        }
        let err = RpcError::new(ErrorCode::NotFound, format!("{id} was stopped"), None);
        self.refuse(replies, err);
    }

    /// Asks the process to stop, and kills it after the timeout.
    fn stop_process(&mut self, id: &str, timeout_ms: Option<u64>) {
        let Some(c) = self.children.get_mut(id) else {
            return;
        };
        let Some(proc) = &c.proc else { return };
        if c.state == ProcState::Stopping {
            return;
        }
        c.state = ProcState::Stopping;
        let pid = c.pid;
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(c.stop.timeout_ms));
        proc.stop(&c.stop);
        let check = Msg::KillCheck {
            id: id.to_string(),
            pid,
        };
        self.timers.push((Instant::now() + timeout, check));
        self.event_state(state_event(id, ProcState::Stopping, Some(pid)));
    }

    fn begin_shutdown(&mut self) {
        self.shutting_down = true;
        for run in self.runs.values() {
            run.proc.kill();
        }
        let ids: Vec<String> = self.children.keys().cloned().collect();
        for id in ids {
            self.stop_one(&id, None);
        }
    }

    /// There are only some seconds, and Windows starts no stop programs now. So
    /// only the children with a direct stop, such as databases, get the time.
    #[cfg(windows)]
    fn on_session_end(&mut self, done: Sender<()>) {
        /// If the session does not end, the core starts a new supervisor.
        const LIMIT: Duration = Duration::from_secs(15);
        self.end_line("the session ends, stopping all children");
        self.event_session_end();
        self.session = Some(done);
        // After the end of the supervisor, the core would start it again.
        self.waits_for_end = true;
        for c in self.children.values_mut() {
            if c.stop.direct.is_none()
                && let Some(proc) = &c.proc
            {
                c.state = ProcState::Stopping;
                proc.kill();
            }
        }
        self.begin_shutdown();
        self.timers.push((Instant::now() + LIMIT, Msg::SessionOver));
    }

    /// Kills what is left of the group (grandchildren). It also has the output open.
    fn kill_rest(&self, id: &str, pid: u32) {
        if let Some(c) = self.children.get(id)
            && c.pid == pid
            && let Some(proc) = &c.proc
        {
            proc.kill();
        }
    }

    fn on_exit(&mut self, id: String, pid: u32, exit: Exit) {
        let Some(c) = self.children.get_mut(&id) else {
            return;
        };
        if c.pid != pid {
            return;
        }
        c.proc = None;
        c.entry = None;
        c.watched = None;
        let asked = c.state == ProcState::Stopping;
        if c.start_again {
            self.start_again(&id);
            return;
        }
        if c.started.elapsed() >= HEALTHY_AFTER {
            c.retries = 0;
        }
        let failed = exit.code != Some(0);
        let wants_restart = !asked
            && match c.restart.policy {
                RestartPolicy::Never => false,
                RestartPolicy::OnFailure => failed,
                RestartPolicy::Always => true,
            };
        // `always` has no limit: a php-cgi worker ends after a number of
        // requests, and that is not a failure.
        let limit = c.restart.policy == RestartPolicy::OnFailure || failed;
        let next = if !wants_restart {
            ProcState::Exited
        } else if limit && c.retries >= c.restart.max_retries {
            ProcState::Failed
        } else {
            ProcState::Backoff
        };
        c.state = next;
        if next == ProcState::Backoff {
            let steps = &c.restart.backoff_ms;
            let step = steps.get(c.retries as usize).or(steps.last());
            let wait = if failed || c.started.elapsed() < Duration::from_secs(1) {
                Duration::from_millis(step.copied().unwrap_or(0))
            } else {
                Duration::ZERO
            };
            if failed {
                c.retries += 1;
            }
            let restart = Msg::Restart {
                id: id.clone(),
                run: c.run,
            };
            self.timers.push((Instant::now() + wait, restart));
        } else {
            self.children.remove(&id);
        }
        let mut ev = state_event(&id, next, Some(pid));
        ev.exit_code = exit.code;
        ev.signal = exit.signal;
        self.event_state(ev);
        self.write_state();
        self.reap_orphans();
    }
}

/// `name`: what did not start, for the usual message.
fn spawn_error(name: &str, program: &str, e: &std::io::Error) -> RpcError {
    if platform::is_blocked(e) {
        let message = format!(
            "Windows blocked {program}. Smart App Control can block a program that it does not \
             know. Its setting is in Windows Security > App & browser control."
        );
        return RpcError::new(ErrorCode::ProgramBlocked, message, None);
    }
    RpcError::new(
        ErrorCode::SpawnFailed,
        format!("cannot start {name}"),
        Some(e.to_string()),
    )
}

/// Small helper so each method arm can return its own result type.
mod erased {
    pub trait Ser {
        fn to_json(&self) -> serde_json::Value;
    }
    impl<T: serde::Serialize> Ser for T {
        fn to_json(&self) -> serde_json::Value {
            serde_json::to_value(self).unwrap_or(serde_json::Value::Null)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Echo;

    impl Methods for Echo {
        fn names(&self) -> &'static [&'static str] {
            &["test.echo", "test.panic"]
        }
        fn call(&self, method: &str, params: Value, cx: &Context) -> Result<Value, RpcError> {
            assert_ne!(method, "test.panic");
            cx.event("test.event", 1);
            Ok(params)
        }
    }

    #[test]
    fn says_that_windows_blocked_a_program() {
        // The code of Smart App Control. It has no meaning on other systems.
        let blocked = std::io::Error::from_raw_os_error(4551);
        let e = spawn_error("a", "php-cgi.exe", &blocked);
        assert_eq!(e.data.code == ErrorCode::ProgramBlocked, cfg!(windows));
        assert_eq!(
            e.message.starts_with("Windows blocked php-cgi.exe."),
            cfg!(windows)
        );
        let missing = std::io::Error::from_raw_os_error(2);
        let e = spawn_error("a", "php-cgi.exe", &missing);
        assert_eq!(e.data.code, ErrorCode::SpawnFailed);
        assert_eq!(e.message, "cannot start a");
    }

    #[test]
    fn methods_of_other_crates() {
        let (tx, rx) = mpsc::channel();
        let mut sup = Supervisor {
            methods: vec![Arc::new(Echo)],
            out: Vec::new(),
            tx,
            data: None,
            children: BTreeMap::new(),
            runs: BTreeMap::new(),
            next_run: 1,
            timers: Vec::new(),
            shutting_down: false,
            shutdown_reply: None,
            session: None,
            session_ends: false,
            waits_for_end: false,
        };
        sup.on_line(r#"{"jsonrpc":"2.0","id":1,"method":"test.echo","params":[7]}"#);
        for _ in 0..2 {
            sup.on_msg(rx.recv().unwrap());
        }
        sup.on_line(r#"{"jsonrpc":"2.0","id":2,"method":"test.panic"}"#);
        sup.on_msg(rx.recv().unwrap());
        let out = String::from_utf8(sup.out).unwrap();
        let lines: Vec<Value> = out
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines[0]["method"], "test.event");
        assert_eq!(lines[1]["result"], serde_json::json!([7]));
        assert_eq!(lines[2]["error"]["data"]["code"], "INTERNAL");
    }
}
