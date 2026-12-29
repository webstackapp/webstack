//! The programs of the companion start without the Visual C++ runtime.
#![cfg(windows)]

#[test]
fn needs_no_visual_cpp_runtime() {
    let program = std::fs::read(env!("CARGO_BIN_EXE_webstack")).unwrap();
    // The names of the libraries that a program needs are plain text in it.
    let text = String::from_utf8_lossy(&program).to_lowercase();
    assert!(!text.contains("vcruntime140"));
    assert!(text.contains("kernel32.dll"));
}
