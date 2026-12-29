//! JSON-RPC 2.0 messages between the core (Electron main) and the companion.
//!
//! Framing: one JSON object per line on stdin/stdout (architecture.md 6.1).
//! The types are the single source: `ts-rs` generates the TypeScript copies
//! in `app/src/shared/rpc/`. Run `cargo test -p webstack-rpc` to
//! write them again.
//!
//! This crate holds only the methods that the companion implements. Other
//! methods of architecture.md 6.2 come with their issues.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use ts_rs::TS;

/// Protocol number. The core and the companion must send the same number in
/// `hello` (architecture.md 6.1). Increase it on each change that is not compatible.
pub const PROTOCOL: u32 = 1;

// ---------------------------------------------------------------- framing

/// A request from the core. `id` is absent for a notification.
#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// A response to one request.
#[derive(Debug, Clone, Serialize)]
pub struct Response {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn ok(id: Value, result: impl Serialize) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(serde_json::to_value(result).unwrap_or(Value::Null)),
            error: None,
        }
    }
    pub fn err(id: Value, error: RpcError) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(error),
        }
    }
}

/// A notification from the companion (no `id`), architecture.md 6.3.
#[derive(Debug, Clone, Serialize)]
pub struct Notification<T: Serialize> {
    pub jsonrpc: &'static str,
    pub method: &'static str,
    pub params: T,
}

impl<T: Serialize> Notification<T> {
    pub fn new(method: &'static str, params: T) -> Self {
        Self {
            jsonrpc: "2.0",
            method,
            params,
        }
    }
}

/// JSON-RPC error object. `data.code` is a stable string (architecture.md 6.1, NFR-11).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    pub data: ErrorData,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ErrorData {
    /// Stable code, for example `PORT_IN_USE`, `NOT_FOUND`.
    pub code: ErrorCode,
    /// The tool's own message, shown to the user as is.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export)]
pub enum ErrorCode {
    ParseError,
    InvalidRequest,
    MethodNotFound,
    InvalidParams,
    ProtocolMismatch,
    NotFound,
    AlreadyRunning,
    SpawnFailed,
    /// Windows does not permit the program, for example Smart App Control. The
    /// message is complete.
    ProgramBlocked,
    NotSupported,
    ShuttingDown,
    // Catalog and builds (catalog.md 2, architecture.md 5).
    BadSignature,
    RevokedKey,
    SchemaTooNew,
    WrongPlatform,
    OldSequence,
    BadCatalog,
    HashMismatch,
    DownloadFailed,
    BadArchive,
    RelocateFailed,
    IoError,
    /// A running child or a task uses the build.
    BuildInUse,
    /// The installer of a system dependency failed.
    InstallFailed,
    /// Another program listens on the port.
    PortInUse,
    /// The helper is not installed or does not answer (SYS-5).
    HelperMissing,
    /// The helper or its installation failed.
    HelperFailed,
    /// The user has no right to do this, for example to write the hosts file.
    PermissionDenied,
    /// `task.cancel` stopped the task, or the user closed or refused a dialog of the system.
    Cancelled,
    /// A system tool did not do its work. `detail` has its message.
    ToolFailed,
    /// A defect in the companion.
    Internal,
}

impl RpcError {
    pub fn new(code: ErrorCode, message: impl Into<String>, detail: Option<String>) -> Self {
        let rpc_code = match code {
            ErrorCode::ParseError => -32700,
            ErrorCode::InvalidRequest => -32600,
            ErrorCode::MethodNotFound => -32601,
            ErrorCode::InvalidParams => -32602,
            _ => -32000,
        };
        Self {
            code: rpc_code,
            message: message.into(),
            data: ErrorData { code, detail },
        }
    }
}

// ---------------------------------------------------------------- methods

/// `hello` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloParams {
    pub protocol: u32,
    pub app_version: String,
}

/// `hello` result.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloResult {
    pub protocol: u32,
    pub companion_version: String,
    pub platform: String,
    pub pid: u32,
}

/// Process description for `proc.start` (architecture.md 4.5). Paths are relative to
/// the data folder, or absolute.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcStart {
    pub id: String,
    pub group: String,
    /// The program and its arguments. Empty with `shell`.
    pub argv: Vec<String>,
    /// A command line of the user, for the shell of the system (PROC-2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shell: Option<String>,
    /// Keeps stdin open, but gives no input. Without it, stdin is empty: some
    /// programs that watch files then stop at once.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub open_stdin: bool,
    /// On Windows, the child has no administrator rights, also if the
    /// supervisor has them. Not together with `shell`.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub limited: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub env_clear: bool,
    /// Without `log`, the output goes only to subscribers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub log: Option<LogSpec>,
    #[serde(default)]
    pub stop: StopSpec,
    /// How `proc.reload` works. Without it, the child cannot reload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reload: Option<ReloadSpec>,
    #[serde(default)]
    pub restart: RestartSpec,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ready: Option<ReadySpec>,
    /// The child inherits the sockets of `ports.acquire`. Only the front
    /// router needs them.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub sockets: bool,
}

/// The companion writes stdout and stderr to rotated files (LOG-4).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LogSpec {
    pub file: String,
    /// A second file for stderr. Without it, stderr goes to `file` too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stderr_file: Option<String>,
    /// At this size the file becomes `<file>.1`. Default 10 MiB.
    #[serde(default = "default_log_bytes")]
    #[ts(type = "number")]
    pub max_bytes: u64,
    /// Number of old files to keep. Default 3.
    #[serde(default = "default_log_keep")]
    pub keep: u32,
}

fn default_log_bytes() -> u64 {
    10 * 1024 * 1024
}

fn default_log_keep() -> u32 {
    3
}

/// What the supervisor does when a child exits and nobody asked it to stop.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RestartSpec {
    #[serde(default)]
    pub policy: RestartPolicy,
    /// After this many restarts in a row the child is `failed`. Default 5.
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
    /// Wait before each restart. The last value repeats.
    #[serde(default = "default_backoff")]
    #[ts(type = "Array<number>")]
    pub backoff_ms: Vec<u64>,
}

fn default_max_retries() -> u32 {
    5
}

fn default_backoff() -> Vec<u64> {
    vec![500, 1000, 2000, 5000, 10_000]
}

impl Default for RestartSpec {
    fn default() -> Self {
        Self {
            policy: RestartPolicy::Never,
            max_retries: default_max_retries(),
            backoff_ms: default_backoff(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum RestartPolicy {
    #[default]
    Never,
    /// Restart after a signal or an exit code that is not 0.
    OnFailure,
    /// Restart after each exit. The number of restarts has no limit, but a
    /// child that exits early still waits (`php-cgi` workers).
    Always,
}

/// When a child counts as ready. Exactly one of `tcp`, `unix`, `http`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReadySpec {
    /// `host:port` accepts a connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tcp: Option<String>,
    /// For `tcp`: the server must also send data first, as MySQL does. It opens
    /// its port before it knows that its settings are correct.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub greeting: bool,
    /// The Unix socket accepts a connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unix: Option<String>,
    /// `http://host:port/path` answers with a status from 200 to 499.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub http: Option<String>,
    #[serde(default = "default_ready_timeout")]
    #[ts(type = "number")]
    pub timeout_ms: u64,
}

fn default_ready_timeout() -> u64 {
    10_000
}

/// How to stop a child (architecture.md 4.5).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StopSpec {
    pub method: StopMethod,
    /// Signal name without `SIG`, for `method: "signal"`. Default `TERM`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<String>,
    /// Stop program and its arguments, for `method: "command"`. `{pid}`
    /// becomes the pid of the child.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub argv: Vec<String>,
    /// Extra environment of the stop program, for example a password.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(optional, as = "Option<BTreeMap<String, String>>")]
    pub env: BTreeMap<String, String>,
    /// Event name, for `method: "event"`. Example: `ap{pid}_shutdown`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub event: Option<String>,
    /// Windows: a stop that needs no other program. If it is not possible,
    /// the supervisor uses `method`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub direct: Option<DirectStop>,
    /// After this time the supervisor kills what is left. Default 15000.
    #[serde(default = "default_stop_timeout")]
    #[ts(type = "number")]
    pub timeout_ms: u64,
}

fn default_stop_timeout() -> u64 {
    15_000
}

impl Default for StopSpec {
    fn default() -> Self {
        Self {
            method: StopMethod::default_for_platform(),
            signal: None,
            argv: Vec::new(),
            env: BTreeMap::new(),
            event: None,
            direct: None,
            timeout_ms: default_stop_timeout(),
        }
    }
}

/// Windows starts no program while the session ends, so a stop program does not
/// work then.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase", tag = "kind")]
#[ts(export)]
pub enum DirectStop {
    /// Set a named event of MySQL or MariaDB. `{pid}` becomes the pid of each
    /// process of the child, because MySQL starts a second one.
    Event { name: String },
    /// Send SIGINT to PostgreSQL, as `pg_ctl stop -m fast` does. Its pid is in
    /// the first line of the file.
    Postgres { pid_file: String },
    /// Send a text to a port, for Redis.
    Tcp { address: String, text: String },
}

/// How to make a child read its config again. The fields work as in
/// `StopSpec`, but the signal goes only to the child, not to its group: the
/// workers of nginx and Apache must not get it.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReloadSpec {
    /// `terminate` is not valid here.
    pub method: StopMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub event: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum StopMethod {
    /// Send a signal to the process group (macOS, Linux).
    Signal,
    /// Run a stop program.
    Command,
    /// Set a Windows named event (Apache).
    Event,
    /// Kill at once (Windows: TerminateJobObject).
    Terminate,
}

impl StopMethod {
    pub fn default_for_platform() -> Self {
        if cfg!(windows) {
            StopMethod::Terminate
        } else {
            StopMethod::Signal
        }
    }
}

/// `proc.start` result.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcStartResult {
    pub pid: u32,
}

/// `proc.stop` params: one of `id` or `group`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcStop {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub timeout_ms: Option<u64>,
}

/// `proc.stop` result. The call returns when the stop is sent; `proc.state`
/// events tell when each child has exited.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcStopResult {
    pub ok: bool,
    /// Ids that got the stop request.
    pub stopping: Vec<String>,
}

/// `proc.run` params: one short command, for example a config test.
/// Paths work as in `proc.start`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcRun {
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub env_clear: bool,
    /// The command reads this file on stdin. Without it, stdin is empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stdin: Option<String>,
    /// After this time the command is killed. Default 30000.
    #[serde(default = "default_run_timeout")]
    #[ts(type = "number")]
    pub timeout_ms: u64,
}

fn default_run_timeout() -> u64 {
    30_000
}

/// `proc.run` result. It comes when the command has ended. Each stream is cut
/// at 64 KiB, and bytes that are not UTF-8 are replaced.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcRunResult {
    /// `null` if a signal or the timeout ended the command.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// `proc.leftovers` and `proc.stop-leftovers` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Leftovers {
    /// The programs of the servers of the app, by absolute path. A program that
    /// is not in the folder of the builds does not count.
    pub programs: Vec<String>,
}

/// The servers that run and that this supervisor did not start (LOG-6).
/// `proc.stop-leftovers` returns those that it could not stop.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LeftoversResult {
    pub processes: Vec<Leftover>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Leftover {
    pub pid: u32,
    /// The name of the program file.
    pub program: String,
}

/// `port.check` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortCheck {
    /// An IP address.
    pub host: String,
    pub port: u16,
}

/// `port.check` result (PRJ-35). The program is known only when the system
/// lets this user see it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortCheckResult {
    pub free: bool,
    /// No program has the port, but this user may not use it.
    #[serde(default)]
    pub denied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pid: Option<u32>,
    /// Without `pid`, this is the name of the systemd service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub program: Option<String>,
    /// Linux: the user of the program, if the program is not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user: Option<String>,
}

impl PortCheckResult {
    /// Asks a different source if a program has the port, but its name is not
    /// known.
    pub fn or_ask(mut self, ask: impl FnOnce() -> Option<(u32, String)>) -> Self {
        if !self.free
            && !self.denied
            && self.program.is_none()
            && let Some((pid, program)) = ask()
        {
            self.pid = Some(pid);
            self.program = Some(program);
        }
        self
    }
}

/// Params of the methods that name one child: `proc.restart`, `proc.reload`,
/// `proc.subscribe`, `proc.unsubscribe`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcId {
    pub id: String,
}

/// One entry of `proc.list`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ChildInfo {
    pub id: String,
    pub group: String,
    /// The last pid, if the child waits for a restart.
    pub pid: u32,
    pub state: ProcState,
    /// Restarts in a row since the child last ran well.
    pub retries: u32,
    /// Milliseconds since start.
    #[ts(type = "number")]
    pub uptime_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcListResult {
    pub children: Vec<ChildInfo>,
}

// ------------------------------------------------- hosts, ports and helper

/// One hostname in the hosts block, with its loopback addresses (DOM-11).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct HostsEntry {
    pub host: String,
    /// `127.0.0.1`
    pub v4: bool,
    /// `::1`
    pub v6: bool,
}

/// `hosts.apply` params: the whole block. An empty list removes the block.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HostsApply {
    pub entries: Vec<HostsEntry>,
}

/// `hosts.read` result.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HostsState {
    /// The entries in the block of the app.
    pub entries: Vec<HostsEntry>,
    /// False if something else changed the block: a marker is missing or
    /// double, or a line is not from the app (DOM-14). `hosts.apply` repairs it.
    pub block_ok: bool,
}

/// `ports.acquire` params: the ports of the front router.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortsAcquire {
    pub http: u16,
    pub https: u16,
}

/// `ports.acquire` result.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortsAcquireResult {
    pub mode: PortsMode,
    /// The open sockets. Empty in `direct` mode.
    pub map: Vec<PortSocket>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum PortsMode {
    /// This user can open the ports, so the router opens them itself.
    Direct,
    /// The supervisor has the sockets. The router gets them with
    /// `sockets: true` in `proc.start`.
    Helper,
}

/// One listening loopback socket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortSocket {
    /// The number of the file descriptor in the child.
    pub fd: i32,
    pub addr: String,
    pub port: u16,
}

/// `cli.request` event: a user command asks the core.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CliRequestEvent {
    #[ts(type = "number")]
    pub id: u64,
    /// `project.list`, `project.status`, `project.start`, `project.stop`,
    /// `project.restart` or `project.open`.
    pub method: String,
    pub params: serde_json::Value,
}

/// `cli.reply` params: the answer of the core to a `cli.request`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CliReply {
    #[ts(type = "number")]
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<RpcError>,
}

/// A project in an answer to a user command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CliProject {
    pub id: String,
    pub name: String,
    pub url: String,
    pub state: String,
    pub parts: Vec<CliPart>,
    /// Why the project does not run correctly.
    pub problem: Option<String>,
}

/// A server or a process of a project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CliPart {
    pub name: String,
    pub state: String,
    pub detail: Option<String>,
}

/// `path.status` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PathStatusParams {
    /// The names of the shims.
    pub commands: Vec<String>,
    /// As in `path.install`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub app: Option<String>,
}

/// `path.install` params.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PathInstallParams {
    /// The program of the app, if a Linux package installed it. The lines in
    /// the profiles do nothing without this file, because the removal of a
    /// package cannot change the files of a user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub app: Option<String>,
}

/// The folder of the shims on the `PATH` of new terminals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PathState {
    Off,
    On,
    /// Something changed the lines of Webstack or their effect.
    /// `path.install` repairs this.
    Changed,
}

/// `path.status` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PathStatus {
    pub state: PathState,
    /// The profiles with lines of Webstack. Empty on Windows.
    pub files: Vec<String>,
    /// Programs that a new terminal starts in place of a shim.
    pub before: Vec<PathProgram>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PathProgram {
    pub command: String,
    pub path: String,
}

/// `helper.status` result. Windows has no helper: there `installed` means
/// that the user may write the hosts file.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelperStatus {
    pub installed: bool,
    pub responding: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub version: Option<String>,
    /// The helper is from another version of the app. `helper.install`
    /// updates it.
    pub outdated: bool,
    /// The helper accepts only a different user of this computer.
    /// `helper.install` changes this.
    #[serde(default)]
    pub other_user: bool,
    /// Why the helper does not respond.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

// ----------------------------------------------- certificates (architecture.md 10)

/// `ca.ensure` result, and the CA in `trust.status`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CaInfo {
    /// The certificate, absolute. The key is never in a result (TLS-1).
    pub cert_path: String,
    /// SHA-256 of the certificate, in lower-case hex.
    pub fingerprint: String,
    /// RFC 3339, UTC.
    pub not_before: String,
    pub not_after: String,
    /// This call made the CA, so no store trusts it yet.
    pub created: bool,
}

/// `ca.bundle` params: a CA bundle for programs that do not read the system
/// store, for example PHP (TLS-21).
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CaBundle {
    /// The file with the public roots, absolute. Without it, the bundle of
    /// the system is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base: Option<String>,
}

/// `ca.bundle` result.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CaBundleResult {
    /// Absolute, or `null` if there are no public roots. A bundle with only
    /// the local CA would break HTTPS to public servers.
    pub path: Option<String>,
}

/// `cert.issue` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CertIssue {
    /// Folder name in `certs/`: the project ID.
    pub name: String,
    pub hostnames: Vec<String>,
    /// Make a new certificate also when the current one is good.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub force: bool,
}

/// `cert.issue` result. Paths are absolute.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CertIssued {
    pub cert_path: String,
    pub key_path: String,
    /// RFC 3339, UTC.
    pub not_after: String,
    /// `false`: the current certificate is good, and nothing changed.
    pub issued: bool,
}

/// A place that can trust the local CA (TLS-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum TrustStore {
    /// macOS: the login keychain. It shows a password dialog.
    Keychain,
    /// Windows: the root store of the user. It shows a dialog.
    WindowsUser,
    /// Linux: the system store, through the helper.
    System,
    /// Linux: the policy for all Firefox profiles. The helper changes it
    /// together with `system`.
    FirefoxPolicy,
    /// Linux: the NSS database of Chrome.
    NssChrome,
    /// macOS and Linux: the existing Firefox profiles.
    FirefoxProfiles,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum TrustState {
    Trusted,
    NotTrusted,
    /// A different store makes the browser trust the CA.
    NotNeeded,
    /// Not trusted, and a change needs `certutil`, which is not installed.
    NeedsCertutil,
    /// The store does not exist here, or the app cannot read it (`detail`).
    Unavailable,
}

/// One entry of `trust.status`, and the result of `trust.install` and
/// `trust.remove` (TLS-3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StoreStatus {
    pub store: TrustStore,
    pub state: TrustState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    /// Not trusted, but the store has an earlier CA of Webstack, which has no
    /// private key. Only on Windows.
    #[serde(default)]
    pub earlier: bool,
}

/// `trust.status` params.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TrustStatus {
    /// The NSS `certutil` of the catalog, absolute. Without it, Linux uses
    /// the one on `PATH`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub certutil: Option<String>,
}

/// `trust.status` result: the stores of this system.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TrustStatusResult {
    /// `null` before the first `ca.ensure`.
    pub ca: Option<CaInfo>,
    pub stores: Vec<StoreStatus>,
}

/// `trust.install` and `trust.remove` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TrustChange {
    pub store: TrustStore,
    /// As in `TrustStatus`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub certutil: Option<String>,
}

// ----------------------------------------------------------- shims (architecture.md 7)

/// `<data>/shim-index.json`. The core writes it, and the shims and the user
/// commands read it, also while the app is closed (architecture.md 3.4).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ShimIndex {
    pub schema: u32,
    /// For a folder that is in no project.
    pub default: ShimScope,
    pub projects: Vec<ShimProject>,
}

impl ShimIndex {
    pub const SCHEMA: u32 = 1;
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ShimProject {
    pub id: String,
    pub name: String,
    /// Absolute path without links.
    pub root: String,
    pub url: String,
    pub scope: ShimScope,
}

/// What the commands start in a folder.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ShimScope {
    /// Folders for the start of `PATH`.
    pub path: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Variables that the terminal can replace.
    pub defaults: BTreeMap<String, String>,
    /// By name of the command. Without an entry, a shim starts the next
    /// program with this name on `PATH` (CLI-13).
    pub programs: BTreeMap<String, ShimProgram>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ShimProgram {
    /// For messages, for example `PHP 8.3.37`.
    pub title: String,
    /// The program with its first arguments. Empty if it is not installed.
    pub argv: Vec<String>,
    /// Variables for this program only, if the terminal does not have them.
    pub env: BTreeMap<String, String>,
    /// If it is not installed, a different program on `PATH` can do the work.
    pub optional: bool,
    /// It is the default version, and not a choice of the project.
    pub default: bool,
}

// ----------------------------------------------------------------- events

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ProcState {
    /// Started; the ready check has not passed yet.
    Starting,
    /// The ready check passed.
    Ready,
    /// Started, with no ready check, or with one that timed out (`detail`).
    /// The child stays up, so the user can read its log (PRJ-32).
    Running,
    Stopping,
    /// Ended, and it will not start again.
    Exited,
    /// Ended. It starts again after a wait.
    Backoff,
    /// Ended too many times in a row, or a restart was not possible.
    Failed,
}

/// `proc.state` event (architecture.md 6.3).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcStateEvent {
    pub id: String,
    pub state: ProcState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<i32>,
    /// Why, in words: a ready check that timed out, a failed restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

/// `proc.output` event, only for ids with a subscription. When the
/// core reads too slowly, chunks are dropped here; the log file has all.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProcOutputEvent {
    pub id: String,
    pub stream: OutputStream,
    /// Raw bytes in base64.
    pub data: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum OutputStream {
    Stdout,
    Stderr,
}

/// `catalog.refresh` params.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CatalogRefresh {
    /// Read only the cached catalog, with no network request.
    #[serde(default)]
    pub cached: bool,
}

/// `download.start` params. The companion takes the build from the catalog
/// that it checked, so the core cannot ask for other files.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DownloadStart {
    /// The caller chooses the ID of the task.
    pub task: String,
    pub package: String,
    pub version: String,
    pub revision: u32,
}

/// `build.remove` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct BuildRemove {
    pub package: String,
    pub version: String,
    pub revision: u32,
}

/// `task.cancel` params.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TaskId {
    pub task: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum TaskPhase {
    Download,
    Verify,
    Unpack,
    /// The installer of a system dependency runs. It cannot be cancelled.
    Install,
}

/// `sysdep.check` params. `id` is in `sysdeps` of the catalog (catalog.md 7).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SysdepId {
    pub id: String,
}

/// `sysdep.check` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SysdepState {
    /// The lowest version of the files. Null if one is missing.
    pub version: Option<String>,
}

/// `sysdep.install` params. The events are those of `download.start`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SysdepInstall {
    /// The core chooses this ID. The events and `task.cancel` have it.
    pub task: String,
    pub id: String,
}

/// `task.progress` event (architecture.md 6.3). `bytes` and `total` are for all files
/// of the task. `total` is 0 if it is not known.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TaskProgressEvent {
    pub task: String,
    pub phase: TaskPhase,
    #[ts(type = "number")]
    pub bytes: u64,
    #[ts(type = "number")]
    pub total: u64,
}

/// `task.done` event (architecture.md 6.3).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TaskDoneEvent {
    pub task: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<RpcError>,
    /// The folder of the build.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

/// Method names, so the core and the companion use the same strings.
pub mod method {
    pub const HELLO: &str = "hello";
    pub const PROC_START: &str = "proc.start";
    pub const PROC_STOP: &str = "proc.stop";
    pub const PROC_RESTART: &str = "proc.restart";
    pub const PROC_RELOAD: &str = "proc.reload";
    pub const PROC_RUN: &str = "proc.run";
    pub const PORT_CHECK: &str = "port.check";
    pub const PROC_SUBSCRIBE: &str = "proc.subscribe";
    pub const PROC_UNSUBSCRIBE: &str = "proc.unsubscribe";
    pub const PROC_LIST: &str = "proc.list";
    pub const PROC_LEFTOVERS: &str = "proc.leftovers";
    pub const PROC_STOP_LEFTOVERS: &str = "proc.stop-leftovers";
    pub const HOSTS_READ: &str = "hosts.read";
    pub const HOSTS_APPLY: &str = "hosts.apply";
    pub const PORTS_ACQUIRE: &str = "ports.acquire";
    pub const HELPER_STATUS: &str = "helper.status";
    pub const HELPER_INSTALL: &str = "helper.install";
    pub const HELPER_UNINSTALL: &str = "helper.uninstall";
    pub const CA_ENSURE: &str = "ca.ensure";
    pub const CA_BUNDLE: &str = "ca.bundle";
    pub const CERT_ISSUE: &str = "cert.issue";
    pub const CLI_LISTEN: &str = "cli.listen";
    pub const CLI_REPLY: &str = "cli.reply";
    pub const EV_CLI_REQUEST: &str = "cli.request";
    pub const PROJECT_LIST: &str = "project.list";
    pub const PROJECT_STATUS: &str = "project.status";
    pub const PROJECT_START: &str = "project.start";
    pub const PROJECT_STOP: &str = "project.stop";
    pub const PROJECT_RESTART: &str = "project.restart";
    pub const PROJECT_OPEN: &str = "project.open";
    pub const PATH_STATUS: &str = "path.status";
    pub const PATH_INSTALL: &str = "path.install";
    pub const PATH_REMOVE: &str = "path.remove";
    pub const TRUST_STATUS: &str = "trust.status";
    pub const TRUST_INSTALL: &str = "trust.install";
    pub const TRUST_REMOVE: &str = "trust.remove";
    pub const SHUTDOWN: &str = "shutdown";
    pub const CATALOG_REFRESH: &str = "catalog.refresh";
    pub const DOWNLOAD_START: &str = "download.start";
    pub const TASK_CANCEL: &str = "task.cancel";
    pub const BUILD_REMOVE: &str = "build.remove";
    pub const SYSDEP_CHECK: &str = "sysdep.check";
    pub const SYSDEP_INSTALL: &str = "sysdep.install";
    pub const EV_TASK_PROGRESS: &str = "task.progress";
    pub const EV_TASK_DONE: &str = "task.done";
    pub const EV_PROC_STATE: &str = "proc.state";
    pub const EV_PROC_OUTPUT: &str = "proc.output";
    /// The session ends, or the system asked the companion to end. All
    /// children stop now, and that is not a problem.
    pub const EV_SESSION_END: &str = "session.end";
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_start_defaults() {
        let p: ProcStart =
            serde_json::from_str(r#"{"id":"a","group":"g","argv":["sleep","9"]}"#).unwrap();
        assert!(!p.env_clear);
        assert_eq!(p.stop.timeout_ms, 15_000);
        assert_eq!(p.stop.method, StopMethod::default_for_platform());
        assert_eq!(p.restart.policy, RestartPolicy::Never);
        assert!(p.log.is_none() && p.ready.is_none());
    }

    #[test]
    fn error_shape() {
        let e = RpcError::new(ErrorCode::NotFound, "no such child", None);
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["code"], -32000);
        assert_eq!(v["data"]["code"], "NOT_FOUND");
        assert!(v["data"].get("detail").is_none());
    }
}
