//! `run/supervisor.json`: the children of this run. The next run uses it to
//! stop what a crash left behind (architecture.md 4.1, 4.5, NFR-4).

use crate::platform;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use webstack_rpc::Leftover;

const SCHEMA: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
pub struct State {
    pub schema: u32,
    pub companion_pid: u32,
    pub children: Vec<Entry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub pid: u32,
    /// Seconds since the Unix epoch, as the system reports it.
    pub start_time: u64,
    pub exe: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard_pid: Option<u32>,
    /// All processes of the job (Windows).
    #[serde(default)]
    pub job_pids: Vec<u32>,
}

/// An entry of the list of processes.
#[derive(Debug, Clone, Copy)]
pub struct Process {
    pub pid: u32,
    pub parent: u32,
}

/// What the system says about a running process.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcInfo {
    pub start_time: u64,
    pub exe: PathBuf,
}

pub fn path(data: &Path) -> PathBuf {
    data.join("run").join("supervisor.json")
}

pub fn write(data: &Path, children: Vec<Entry>) {
    let state = State {
        schema: SCHEMA,
        companion_pid: std::process::id(),
        children,
    };
    let target = path(data);
    let result = (|| {
        std::fs::create_dir_all(data.join("run"))?;
        let tmp = target.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&state)?)?;
        std::fs::rename(&tmp, &target)
    })();
    if let Err(e) = result {
        log_line!("supervisor: cannot write {}: {e}", target.display());
    }
}

/// After a crash of the core, the last supervisor can still stop its children.
/// It knows the correct method, so the new one waits for its end.
pub fn wait_for_last_run(data: &Path, limit: Duration) {
    let last = std::fs::read(path(data))
        .ok()
        .and_then(|raw| serde_json::from_slice::<State>(&raw).ok());
    let (Some(last), Ok(exe)) = (last, std::env::current_exe()) else {
        return;
    };
    let end = Instant::now() + limit;
    while last.companion_pid != std::process::id()
        && platform::proc_info(last.companion_pid).is_some_and(|p| p.exe == exe)
        && Instant::now() < end
    {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Stops the children that the last run left behind. A process counts only
/// when its pid, start time and executable match, and the executable is in
/// `<data>/builds/`. So a new process with an old pid is safe.
pub fn stop_leftovers(data: &Path, grace: Duration) {
    let Ok(raw) = std::fs::read(path(data)) else {
        return;
    };
    let Ok(state) = serde_json::from_slice::<State>(&raw) else {
        log_line!("supervisor: supervisor.json is not readable, leftovers are not checked");
        return;
    };
    let Ok(builds) = data.join("builds").canonicalize() else {
        return;
    };
    let find = || -> Vec<u32> {
        let mut pids: Vec<u32> = state
            .children
            .iter()
            .flat_map(|c| platform::tree_of(c).into_iter().map(move |pid| (c, pid)))
            .filter(|(c, pid)| {
                platform::proc_info(*pid).is_some_and(|now| is_leftover(c, *pid, &now, &builds))
            })
            .map(|(_, pid)| pid)
            .collect();
        pids.sort_unstable();
        pids.dedup();
        pids
    };
    let left = find();
    if left.is_empty() {
        return;
    }
    log_line!("supervisor: stopping leftovers of the last run: {left:?}");
    stop_all(find, grace);
}

/// Stops the processes that `find` returns, and kills those that do not stop in time.
fn stop_all(find: impl Fn() -> Vec<u32>, grace: Duration) {
    for pid in find() {
        platform::stop_pid(pid, false);
    }
    let end = Instant::now() + grace;
    while Instant::now() < end {
        if find().is_empty() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    for pid in find() {
        log_line!("supervisor: leftover {pid} did not stop in time, killing");
        platform::stop_pid(pid, true);
    }
}

/// The servers of the app that run, but do not belong to this supervisor
/// (LOG-6). `stop_leftovers` misses them if `supervisor.json` is lost. The
/// user can start other programs of the builds, so only `programs` count.
/// `children` are the children of this run.
pub fn strays(data: &Path, children: &[Entry], programs: &[PathBuf]) -> Vec<Leftover> {
    let Ok(builds) = data.join("builds").canonicalize() else {
        return Vec::new();
    };
    let programs: HashSet<PathBuf> = programs
        .iter()
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.starts_with(&builds))
        .collect();
    let all = platform::processes();
    let mut own: HashSet<u32> = children.iter().flat_map(platform::tree_of).collect();
    own.insert(std::process::id());
    add_descendants(&mut own, &all, |pid| {
        platform::proc_info(pid).map(|i| i.start_time)
    });
    all.iter()
        .filter(|p| !own.contains(&p.pid))
        .filter_map(|p| {
            let exe = platform::proc_info(p.pid)?.exe.canonicalize().ok()?;
            programs.contains(&exe).then(|| Leftover {
                pid: p.pid,
                program: exe
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            })
        })
        .collect()
}

/// Adds the children of the processes in `own`, and their children.
/// Windows keeps the pid of a parent that has ended, and a new process can get
/// that pid. So a parent counts only if it did not start after its child.
fn add_descendants(
    own: &mut HashSet<u32>,
    all: &[Process],
    start_time: impl Fn(u32) -> Option<u64>,
) {
    // The children of a process can come before it in the list.
    loop {
        let new: Vec<u32> = all
            .iter()
            .filter(|p| !own.contains(&p.pid) && own.contains(&p.parent))
            .filter(|p| start_time(p.parent) <= start_time(p.pid))
            .map(|p| p.pid)
            .collect();
        if new.is_empty() {
            return;
        }
        own.extend(new);
    }
}

/// Stops them, and returns those that still run.
pub fn stop_strays(
    data: &Path,
    children: &[Entry],
    programs: &[PathBuf],
    grace: Duration,
) -> Vec<Leftover> {
    let find = || strays(data, children, programs);
    log_line!("supervisor: stopping {:?}", find());
    stop_all(|| find().iter().map(|p| p.pid).collect(), grace);
    // A killed process can stay visible for a moment.
    std::thread::sleep(Duration::from_millis(100));
    find()
}

fn is_leftover(child: &Entry, pid: u32, now: &ProcInfo, builds: &Path) -> bool {
    // On Linux the start time comes from the boot time, which can move by a
    // second when the clock is corrected.
    const SLACK: u64 = 2;
    let in_builds = now
        .exe
        .canonicalize()
        .unwrap_or_else(|_| now.exe.clone())
        .starts_with(builds);
    let same_start = now.start_time.abs_diff(child.start_time) <= SLACK;
    if pid == child.pid {
        in_builds && same_start && now.exe == child.exe
    } else {
        // Another process of the same group or job starts after its leader.
        in_builds && now.start_time + SLACK >= child.start_time
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftover_rules() {
        let dir = tempfile::tempdir().unwrap();
        let builds = dir.path().canonicalize().unwrap();
        let exe = builds.join("nginx");
        std::fs::write(&exe, "").unwrap();
        let outside = std::env::current_exe().unwrap();
        let child = Entry {
            id: "a".into(),
            pid: 10,
            start_time: 1000,
            exe: exe.clone(),
            guard_pid: None,
            job_pids: vec![],
        };
        let info = |start_time, exe: &Path| ProcInfo {
            start_time,
            exe: exe.into(),
        };
        assert!(is_leftover(&child, 10, &info(1000, &exe), &builds));
        assert!(is_leftover(&child, 10, &info(1001, &exe), &builds));
        // The pid was used again.
        assert!(!is_leftover(&child, 10, &info(5000, &exe), &builds));
        assert!(!is_leftover(&child, 10, &info(1000, &outside), &builds));
        // A worker of the same group.
        assert!(is_leftover(&child, 11, &info(5000, &exe), &builds));
        assert!(!is_leftover(&child, 11, &info(500, &exe), &builds));
        assert!(!is_leftover(&child, 11, &info(5000, &outside), &builds));
    }

    #[test]
    fn a_process_with_the_pid_of_an_old_parent_has_no_children() {
        let process = |pid, parent| Process { pid, parent };
        // 20 is a child of the supervisor 10. The parent of 30 has ended, and
        // 20 has its pid now.
        let all = [
            process(21, 20),
            process(20, 10),
            process(30, 20),
            process(31, 30),
        ];
        let start_time = |pid| Some(if pid >= 30 { 100 } else { 500 });
        let mut own = HashSet::from([10]);
        add_descendants(&mut own, &all, start_time);
        assert_eq!(own, HashSet::from([10, 20, 21]));
    }

    #[test]
    fn this_process_is_visible() {
        let me = platform::proc_info(std::process::id()).expect("info");
        assert_eq!(
            me.exe.canonicalize().unwrap(),
            std::env::current_exe().unwrap().canonicalize().unwrap()
        );
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(now.abs_diff(me.start_time) < 600, "{}", me.start_time);
    }
}
