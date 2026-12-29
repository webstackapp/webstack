use std::ffi::{OsStr, OsString};
use std::io::Result;
use std::os::unix::process::CommandExt;
use std::process::Command;

/// Replaces this process with the program, so it gets the streams and all
/// signals, and its exit code goes to the terminal (CLI-16).
pub fn run(file: &OsStr, first: &[String], args: &[OsString]) -> Result<i32> {
    Err(Command::new(file).args(first).args(args).exec())
}
