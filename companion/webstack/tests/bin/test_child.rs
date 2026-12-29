//! Child process for the supervisor tests. It works the same way on all
//! platforms. The steps come from the arguments, in order:
//!
//! - `out:<text>`, `err:<text>`: write a line
//! - `env:<name>`: write the value of a variable
//! - `append:<file>`: append a line to a file
//! - `listen:<host:port>`: accept connections from now on
//! - `fd:<n>`: answer connections on an inherited socket with its port
//! - `ignore:TERM`: ignore SIGTERM (macOS, Linux)
//! - `sleep:<ms>`
//! - `spawn:<file>`: start a copy that sleeps, and write its pid to a file
//! - `stdin:<text>`: read stdin to its end, then write a line
//! - `cat:`: write stdin to stdout
//! - `slow-stop:<file>`: on SIGTERM, wait 300 ms, write "stopped" to the file
//!   and end (macOS, Linux)
//! - `slow-event:<file>`: the same for the event `WebstackTest<pid>` (Windows)
//! - `admin:`: write if it has administrator rights (Windows)
//! - `exit:<code>`

use std::io::Write;
use std::net::TcpListener;
use std::process::Command;
use std::thread::sleep;
use std::time::Duration;

fn main() {
    for step in std::env::args().skip(1) {
        let (kind, value) = step.split_once(':').expect("kind:value");
        match kind {
            "out" => println!("{value}"),
            "err" => eprintln!("{value}"),
            "env" => println!("{}", std::env::var(value).unwrap_or_default()),
            "append" => {
                let mut f = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(value)
                    .expect("open");
                writeln!(f, "{}", std::process::id()).expect("append");
            }
            "listen" => {
                let l = TcpListener::bind(value).expect("bind");
                std::thread::spawn(move || for _ in l.incoming() {});
            }
            #[cfg(unix)]
            "fd" => {
                use std::os::fd::FromRawFd;
                let fd = value.parse().expect("fd");
                // SAFETY: the parent passed this socket, and only this step
                // uses it.
                let l = unsafe { TcpListener::from_raw_fd(fd) };
                let port = l.local_addr().expect("a socket").port();
                std::thread::spawn(move || {
                    for s in l.incoming() {
                        let _ = write!(s.expect("connection"), "{port}");
                    }
                });
            }
            #[cfg(unix)]
            "ignore" => {
                // SAFETY: SIG_IGN is a valid handler.
                unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
            }
            "sleep" => sleep(Duration::from_millis(value.parse().expect("ms"))),
            // The supervisor or the guard ends the copy; nobody waits for it here.
            #[allow(clippy::zombie_processes)]
            "spawn" => {
                let child = Command::new(std::env::current_exe().expect("exe"))
                    .arg("sleep:300000")
                    .spawn()
                    .expect("spawn");
                std::fs::write(value, child.id().to_string()).expect("pid file");
            }
            "cat" => {
                std::io::copy(&mut std::io::stdin(), &mut std::io::stdout()).expect("cat");
            }
            "stdin" => {
                std::io::copy(&mut std::io::stdin(), &mut std::io::sink()).expect("stdin");
                println!("{value}");
            }
            #[cfg(unix)]
            "slow-stop" => {
                // SAFETY: the signal is blocked before other threads start, so
                // only `sigwait` gets it.
                let set = unsafe {
                    let mut set = std::mem::zeroed();
                    libc::sigemptyset(&mut set);
                    libc::sigaddset(&mut set, libc::SIGTERM);
                    libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
                    set
                };
                let file = value.to_string();
                std::thread::spawn(move || {
                    let mut sig = 0;
                    // SAFETY: valid pointers.
                    unsafe { libc::sigwait(&set, &mut sig) };
                    sleep(Duration::from_millis(300));
                    std::fs::write(file, "stopped").expect("write");
                    std::process::exit(0);
                });
            }
            #[cfg(windows)]
            "slow-event" => {
                use windows_sys::Win32::System::Threading::{
                    CreateEventW, INFINITE, WaitForSingleObject,
                };
                let name = format!("WebstackTest{}\0", std::process::id());
                let name: Vec<u16> = name.encode_utf16().collect();
                // SAFETY: the name ends with NUL; the handle stays open.
                let event = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) } as usize;
                let file = value.to_string();
                std::thread::spawn(move || {
                    // SAFETY: the handle is valid.
                    unsafe { WaitForSingleObject(event as _, INFINITE) };
                    sleep(Duration::from_millis(300));
                    std::fs::write(file, "stopped").expect("write");
                    std::process::exit(0);
                });
            }
            #[cfg(windows)]
            "admin" => println!("admin {}", webstack_supervisor::limited::is_admin()),
            "exit" => std::process::exit(value.parse().expect("code")),
            _ => panic!("unknown step: {step}"),
        }
    }
}
