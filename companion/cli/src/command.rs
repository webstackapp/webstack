//! What the user sees in a terminal.

use crate::channel;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::path::{Path, PathBuf};
use webstack_rpc::{CliProject, RpcError, ShimIndex, ShimProject, method};
use webstack_shim::{Place, Program};

const FAILED: i32 = 1;
const USAGE: i32 = 2;
/// The app must run for this command (CLI-21).
const NOT_RUNNING: i32 = 3;
const NOT_FOUND: i32 = 127;

pub const HELP: &str = "\
Usage: webstack <command>

  list                 show all projects
  status [project]     show the state of a project
  start [project]      start a project
  stop [project]       stop a project
  restart [project]    restart a project
  open [project]       open a project in the browser
  which <command>      show which program a command starts in this folder

Without a project, a command uses the project of the current folder. A project
is a value of PROJECT or NAME from `webstack list`.
";

struct Failure(i32, String);

type Outcome = Result<(), Failure>;

/// Runs the command and returns its exit code.
pub fn run(args: &[OsString]) -> i32 {
    let args: Vec<String> = args.iter().map(|a| a.to_string_lossy().into()).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match command(&args) {
        Ok(()) => 0,
        Err(Failure(code, message)) => {
            if !message.is_empty() {
                eprintln!("{message}");
            }
            code
        }
    }
}

fn command(args: &[&str]) -> Outcome {
    let data = crate::data_folder().ok_or_else(|| fail("Webstack has no data folder."))?;
    let cli = Cli {
        index: webstack_shim::read_index(&data.join("shims")).map_err(|e| fail(&capital(&e)))?,
        folder: std::env::current_dir().ok(),
        data,
    };
    match *args {
        ["list"] => cli.list(),
        ["which", name] => cli.which(name),
        ["status", ref rest @ ..] if rest.len() < 2 => cli.status(cli.project(rest)?),
        ["start", ref rest @ ..] if rest.len() < 2 => {
            cli.change(method::PROJECT_START, cli.project(rest)?)
        }
        ["stop", ref rest @ ..] if rest.len() < 2 => {
            cli.change(method::PROJECT_STOP, cli.project(rest)?)
        }
        ["restart", ref rest @ ..] if rest.len() < 2 => {
            cli.change(method::PROJECT_RESTART, cli.project(rest)?)
        }
        ["open", ref rest @ ..] if rest.len() < 2 => {
            let project = cli.project(rest)?;
            cli.ask::<Value>(method::PROJECT_OPEN, json!({ "id": project.id }))?;
            Ok(())
        }
        _ => Err(Failure(
            USAGE,
            format!(
                "webstack: this command is not known: {}\n\n{HELP}",
                args.join(" ")
            ),
        )),
    }
}

fn fail(message: &str) -> Failure {
    Failure(FAILED, message.into())
}

fn capital(text: &impl ToString) -> String {
    let text = text.to_string();
    let first = text.chars().next().map(char::to_uppercase);
    first
        .into_iter()
        .flatten()
        .chain(text.chars().skip(1))
        .collect()
}

struct Cli {
    data: PathBuf,
    index: ShimIndex,
    folder: Option<PathBuf>,
}

impl Cli {
    /// The names, or the folder, are enough to find it without the app.
    fn project(&self, args: &[&str]) -> Result<&ShimProject, Failure> {
        let Some(name) = args.first() else {
            return Place::find(&self.index, self.folder.as_deref())
                .project
                .ok_or_else(|| {
                    fail("This folder is not in a project of Webstack. Give the name of a project.")
                });
        };
        find(&self.index.projects, name).map_err(|e| fail(&e))
    }

    fn list(&self) -> Outcome {
        // The state is more information, if the app runs.
        let states: Vec<CliProject> = self
            .ask(method::PROJECT_LIST, json!({}))
            .unwrap_or_default();
        if self.index.projects.is_empty() {
            println!("Webstack has no projects.");
            return Ok(());
        }
        let mut rows = vec![];
        for p in &self.index.projects {
            let state = states.iter().find(|s| s.id == p.id);
            let state = state.map_or("", |s| s.state.as_str());
            rows.push([&p.id, &p.name, state, &p.url, &p.root].map(String::from));
        }
        rows.sort_by_key(|r| r[1].to_lowercase());
        rows.insert(
            0,
            ["PROJECT", "NAME", "STATE", "ADDRESS", "FOLDER"].map(String::from),
        );
        let used = |i: &usize| *i != 2 || !states.is_empty();
        print!("{}", table(&rows, &(0..5).filter(used).collect::<Vec<_>>()));
        Ok(())
    }

    fn which(&self, name: &str) -> Outcome {
        let place = Place::find(&self.index, self.folder.as_deref());
        let program = place
            .program(name, &self.data.join("shims"))
            .map_err(|e| Failure(NOT_FOUND, capital(&e)))?;
        // Only the program is on stdout, for scripts.
        match program {
            Program::Build(p) => {
                println!("{}", p.argv.join(" "));
                let why = match place.project {
                    Some(project) if !p.default => {
                        format!("version of the project \"{}\"", project.name)
                    }
                    Some(project) => {
                        format!(
                            "default version, because the project \"{}\" has none",
                            project.name
                        )
                    }
                    None => "default version, because this folder is not in a project".into(),
                };
                eprintln!("{}, {why}", p.title);
            }
            Program::System(path) => {
                println!("{}", path.display());
                eprintln!(
                    "The next program on PATH, because Webstack has no version of {name} for this folder"
                );
            }
        }
        Ok(())
    }

    fn status(&self, project: &ShimProject) -> Outcome {
        let status: CliProject = self.ask(method::PROJECT_STATUS, json!({ "id": project.id }))?;
        print!("{}", describe(&status));
        Ok(())
    }

    fn change(&self, method: &str, project: &ShimProject) -> Outcome {
        let status: CliProject = self.ask(method, json!({ "id": project.id }))?;
        print!("{}", describe(&status));
        let stopped = method == method::PROJECT_STOP;
        match status.state.as_str() {
            "running" if !stopped => Ok(()),
            "stopped" if stopped => Ok(()),
            // The text has the reason.
            _ => Err(Failure(FAILED, String::new())),
        }
    }

    /// One request to the app.
    fn ask<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T, Failure> {
        let answer = exchange(&self.data, method, params).map_err(|e| match e.kind() {
            ErrorKind::PermissionDenied => fail("Webstack runs for a different user."),
            _ => Failure(
                NOT_RUNNING,
                "Webstack is not running. Start the app.".into(),
            ),
        })?;
        let mut answer: Value = serde_json::from_str(&answer)
            .map_err(|_| Failure(NOT_RUNNING, "Webstack closed before it answered.".into()))?;
        if let Ok(error) = serde_json::from_value::<RpcError>(answer["error"].take()) {
            return Err(fail(&error.message));
        }
        serde_json::from_value(answer["result"].take()).map_err(|_| {
            fail("This command and the app have different versions. Start the app again.")
        })
    }
}

/// An ID, or a name that only one project has.
fn find<'a>(projects: &'a [ShimProject], name: &str) -> Result<&'a ShimProject, String> {
    if let Some(project) = projects.iter().find(|p| p.id == name) {
        return Ok(project);
    }
    let same = |p: &&ShimProject| p.name.to_lowercase() == name.to_lowercase();
    match *projects.iter().filter(same).collect::<Vec<_>>() {
        [project] => Ok(project),
        [] => Err(format!(
            "Webstack has no project \"{name}\". `webstack list` shows all projects."
        )),
        ref more => {
            let ids: Vec<&str> = more.iter().map(|p| p.id.as_str()).collect();
            let ids = ids.join(", ");
            Err(format!(
                "More than one project has the name \"{name}\". Use one of these: {ids}"
            ))
        }
    }
}

fn exchange(data: &Path, method: &str, params: Value) -> std::io::Result<String> {
    let mut stream = channel::connect(data)?;
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let mut answer = String::new();
    // The app can close at any time. Then the answer is empty.
    if stream.write_all(format!("{request}\n").as_bytes()).is_ok() {
        let _ = BufReader::new(stream).read_line(&mut answer);
    }
    Ok(answer)
}

fn describe(p: &CliProject) -> String {
    let mut text = format!("{}: {}\n", p.name, p.state);
    if p.state != "stopped" {
        text += &format!("  {}\n", p.url);
    }
    for part in &p.parts {
        text += &format!("  {}: {}\n", part.name, part.state);
        if let Some(detail) = &part.detail {
            text += &format!("    {}\n", detail.replace('\n', "\n    "));
        }
    }
    if let Some(problem) = &p.problem {
        text += &format!("  {}\n", problem.replace('\n', "\n  "));
    }
    text
}

/// The columns have the width of their longest text.
fn table(rows: &[[String; 5]], columns: &[usize]) -> String {
    let width = |c: usize| rows.iter().map(|r| r[c].chars().count()).max().unwrap_or(0);
    let widths: Vec<usize> = columns.iter().map(|&c| width(c)).collect();
    let mut text = String::new();
    for row in rows {
        let cells = columns.iter().zip(&widths);
        let line: String = cells.map(|(&c, w)| format!("{:w$}  ", row[c])).collect();
        text += line.trim_end();
        text.push('\n');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_project_only_if_the_name_is_clear() {
        let project = |id: &str, name: &str| ShimProject {
            id: id.into(),
            name: name.into(),
            ..Default::default()
        };
        let all = [
            project("shop", "Shop"),
            project("shop-2", "Shop"),
            project("blog", "My blog"),
        ];
        let id = |name| find(&all, name).map(|p| p.id.as_str());
        assert_eq!(id("shop"), Ok("shop"));
        assert_eq!(id("my BLOG"), Ok("blog"));
        assert!(id("Shop").unwrap_err().ends_with(": shop, shop-2"));
        assert!(id("other").unwrap_err().contains("no project"));
    }
}
