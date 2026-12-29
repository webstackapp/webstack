//! The RPC methods of this crate (architecture.md 6.2): `catalog.refresh`,
//! `download.start`, `task.cancel`, `build.remove`, `sysdep.check` and
//! `sysdep.install`.

use crate::cache::{Cache, Loaded, Source};
use crate::download::Downloader;
use crate::install::{self, Paths};
use crate::model::{Catalog, Sysdep};
use crate::{Error, keys, sysdep, verify};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Once, PoisonError};
use std::thread;
use ts_rs::TS;
use webstack_rpc::{
    BuildRemove, CatalogRefresh, DownloadStart, ErrorCode, RpcError, SysdepId, SysdepInstall,
    SysdepState, TaskDoneEvent, TaskId, TaskPhase, TaskProgressEvent, method,
};
use webstack_supervisor::methods::{Context, Methods, params};

/// The GitHub Pages site of the binaries repository. It has its own domain, so
/// the host can change and installed apps continue to get the catalog.
const CATALOG_URL: &str = "https://catalog.webstackapp.dev";

/// `catalog.refresh` result.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct CatalogResult {
    /// `null` if there is no valid catalog, also not in the cache.
    catalog: Option<Catalog>,
    from_cache: bool,
    /// When the app got this catalog.
    fetched_at: Option<String>,
    /// New downloads need the user to confirm.
    expired: bool,
    /// Why the catalog is from the cache, or why there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    error: Option<RpcError>,
}

struct Task {
    cancel: Arc<AtomicBool>,
    dir: PathBuf,
}

struct Shared {
    source: Source,
    downloader: Downloader,
    cleaned: Once,
    /// Only one refresh runs at a time. Downloads can start during it.
    refreshing: Mutex<()>,
    /// The catalog that the core has.
    catalog: Mutex<Option<Arc<Catalog>>>,
    tasks: Mutex<HashMap<String, Task>>,
}

pub struct CatalogMethods(Arc<Shared>);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl CatalogMethods {
    pub fn new() -> Result<Self, Error> {
        #[cfg(debug_assertions)]
        if let Some(test) = Self::test_catalog() {
            return test;
        }
        Ok(Self::with(
            Source {
                url: CATALOG_URL.into(),
                keys: keys::built_in()?,
                platform: verify::current_platform(),
            },
            Downloader::new(),
        ))
    }

    pub fn with(source: Source, downloader: Downloader) -> Self {
        Self(Arc::new(Shared {
            source,
            downloader,
            cleaned: Once::new(),
            refreshing: Mutex::default(),
            catalog: Mutex::default(),
            tasks: Mutex::default(),
        }))
    }

    /// A local catalog for tests. Release builds do not have this code.
    #[cfg(debug_assertions)]
    fn test_catalog() -> Option<Result<Self, Error>> {
        let url = std::env::var("WEBSTACK_TEST_CATALOG_URL").ok()?;
        let key = std::env::var("WEBSTACK_TEST_CATALOG_KEY").ok()?;
        Some(verify::TrustedKey::from_base64(&key).map(|key| {
            Self::with(
                Source {
                    url,
                    keys: vec![key],
                    platform: verify::current_platform(),
                },
                Downloader::for_local_tests(),
            )
        }))
    }
}

impl Methods for CatalogMethods {
    fn names(&self) -> &'static [&'static str] {
        &[
            method::CATALOG_REFRESH,
            method::DOWNLOAD_START,
            method::TASK_CANCEL,
            method::BUILD_REMOVE,
            method::SYSDEP_CHECK,
            method::SYSDEP_INSTALL,
        ]
    }

    fn call(&self, name: &str, args: Value, cx: &Context) -> Result<Value, RpcError> {
        let data = cx.data.as_deref().ok_or_else(|| {
            RpcError::new(
                ErrorCode::NotSupported,
                "the companion has no data folder",
                None,
            )
        })?;
        let shared = &self.0;
        shared
            .cleaned
            .call_once(|| install::clean(&Paths::new(data)));
        match name {
            method::CATALOG_REFRESH => {
                // `params` is absent in a call with no arguments.
                let p = match args {
                    Value::Null => CatalogRefresh::default(),
                    args => params(args)?,
                };
                Ok(to_value(shared.refresh(data, p.cached)))
            }
            method::DOWNLOAD_START => {
                let p: DownloadStart = params(args)?;
                shared.start(p, data, cx)
            }
            method::TASK_CANCEL => {
                let p: TaskId = params(args)?;
                let tasks = lock(&shared.tasks);
                let task = tasks.get(&p.task).ok_or_else(|| {
                    RpcError::new(ErrorCode::NotFound, format!("no task {}", p.task), None)
                })?;
                task.cancel.store(true, Ordering::Relaxed);
                Ok(json!({ "ok": true }))
            }
            method::SYSDEP_CHECK => {
                let p: SysdepId = params(args)?;
                let version = sysdep::version(&shared.sysdep(&p.id)?)?;
                Ok(to_value(SysdepState { version }))
            }
            method::SYSDEP_INSTALL => {
                let p: SysdepInstall = params(args)?;
                shared.install_sysdep(p, data, cx)
            }
            _ => {
                let p: BuildRemove = params(args)?;
                shared.remove(&p, data, &cx.programs)?;
                Ok(json!({ "ok": true }))
            }
        }
    }
}

impl Shared {
    fn refresh(&self, data: &Path, cached: bool) -> CatalogResult {
        let _one = (!cached).then(|| lock(&self.refreshing));
        let cache = Cache {
            source: &self.source,
            dir: data.join("catalog"),
        };
        let mut error = None;
        let mut loaded = None;
        if !cached {
            match cache.refresh(&self.downloader) {
                Ok(l) => loaded = Some(l),
                Err(e) => error = Some(e),
            }
        }
        let from_cache = loaded.is_none();
        if from_cache {
            loaded = cache.load().unwrap_or_else(|e| {
                // The reason of the refresh helps the user more.
                error.get_or_insert(e);
                None
            });
        }
        let (checked, fetched_at) = match loaded {
            Some(Loaded { checked, fetched }) => (Some(checked), fetched),
            None => (None, None),
        };
        let expired = checked.as_ref().is_some_and(|c| c.expired);
        let catalog = checked.map(|c| c.catalog);
        *lock(&self.catalog) = catalog.clone().map(Arc::new);
        CatalogResult {
            catalog,
            from_cache,
            fetched_at,
            expired,
            error: error.map(RpcError::from),
        }
    }

    fn start(
        self: &Arc<Self>,
        p: DownloadStart,
        data: &Path,
        cx: &Context,
    ) -> Result<Value, RpcError> {
        let catalog = lock(&self.catalog).clone();
        let not_found = || Error::NotFound(format!("{} {}-{}", p.package, p.version, p.revision));
        let catalog = catalog.ok_or_else(not_found)?;
        catalog
            .find(&p.package, &p.version, p.revision)
            .ok_or_else(not_found)?;
        let paths = Paths::new(data);
        let dir = paths.build(&p.package, &p.version, p.revision)?;
        let shared = self.clone();
        self.spawn(p.task.clone(), dir, cx, move |cancel, progress| {
            let item = catalog
                .find(&p.package, &p.version, p.revision)
                .expect("start has checked it");
            install::install(&shared.downloader, &paths, item, cancel, progress).map(Some)
        })
    }

    fn sysdep(&self, id: &str) -> Result<Sysdep, Error> {
        let catalog = lock(&self.catalog).clone();
        let found = catalog.as_ref().and_then(|c| c.sysdep(id));
        found.cloned().ok_or_else(|| Error::NotFound(id.into()))
    }

    fn install_sysdep(
        self: &Arc<Self>,
        p: SysdepInstall,
        data: &Path,
        cx: &Context,
    ) -> Result<Value, RpcError> {
        let dep = self.sysdep(&p.id)?;
        let dir = Paths::new(data).sysdep(&dep.id)?;
        let shared = self.clone();
        self.spawn(p.task, dir.clone(), cx, move |cancel, progress| {
            sysdep::install(&shared.downloader, &dep, &dir, cancel, progress).map(|()| None)
        })
    }

    /// Runs `work` in its own thread, with the events of a task. Two tasks
    /// cannot use the same folder.
    fn spawn(
        self: &Arc<Self>,
        task: String,
        dir: PathBuf,
        cx: &Context,
        work: impl FnOnce(&AtomicBool, install::Progress) -> Result<Option<PathBuf>, Error>
        + Send
        + 'static,
    ) -> Result<Value, RpcError> {
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut tasks = lock(&self.tasks);
            if tasks.contains_key(&task) || tasks.values().any(|t| t.dir == dir) {
                return Err(RpcError::new(
                    ErrorCode::AlreadyRunning,
                    "this download runs",
                    None,
                ));
            }
            let cancel = cancel.clone();
            tasks.insert(task.clone(), Task { cancel, dir });
        }
        let (shared, cx) = (self.clone(), cx.clone());
        let result = json!({ "task": task });
        thread::spawn(move || {
            let mut progress = |phase: TaskPhase, bytes: u64, total: u64| {
                let event = TaskProgressEvent {
                    task: task.clone(),
                    phase,
                    bytes,
                    total,
                };
                cx.event(method::EV_TASK_PROGRESS, event);
            };
            // The core waits for `task.done`, so a panic must send it too.
            let work = std::panic::AssertUnwindSafe(|| work(&cancel, &mut progress));
            let result = match std::panic::catch_unwind(work) {
                Ok(r) => r.map_err(RpcError::from),
                Err(_) => Err(RpcError::new(
                    ErrorCode::Internal,
                    "the download stopped because of a defect",
                    None,
                )),
            };
            lock(&shared.tasks).remove(&task);
            let (path, error) = match result {
                Ok(path) => (path.map(|p| p.to_string_lossy().into_owned()), None),
                Err(e) => (None, Some(e)),
            };
            let done = TaskDoneEvent {
                task,
                ok: error.is_none(),
                error,
                path,
            };
            cx.event(method::EV_TASK_DONE, done);
        });
        Ok(result)
    }

    fn remove(&self, p: &BuildRemove, data: &Path, programs: &[PathBuf]) -> Result<(), Error> {
        let dir = Paths::new(data).build(&p.package, &p.version, p.revision)?;
        // The lock stays, so no install of the same build starts now.
        let tasks = lock(&self.tasks);
        if tasks.values().any(|t| t.dir == dir) {
            return Err(Error::InUse("a download of it runs".into()));
        }
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        if let Some(program) = programs.iter().find(|x| real(x).starts_with(real(&dir))) {
            return Err(Error::InUse(format!("{} runs", program.display())));
        }
        install::remove(&dir)
    }
}

fn to_value(v: impl Serialize) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}
