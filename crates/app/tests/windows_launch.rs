//! Windows launches stay console-free while preserving redirected communication.
#![cfg(windows)]

use std::io::Write;
use std::process::{Command, Stdio};

const SDM: &str = env!("CARGO_BIN_EXE_sdm");

#[test]
fn executable_uses_gui_subsystem() {
    let exe = std::fs::read(SDM).unwrap();
    let pe = u32::from_le_bytes(exe[0x3c..0x40].try_into().unwrap()) as usize;
    assert_eq!(&exe[pe..pe + 4], b"PE\0\0");
    // Subsystem is at offset 68 in both PE32 and PE32+ optional headers.
    let offset = pe + 24 + 68;
    let subsystem = u16::from_le_bytes(exe[offset..offset + 2].try_into().unwrap());
    assert_eq!(subsystem, 2, "browser launches must not allocate a console");
}

#[test]
fn cli_version_supports_redirected_output() {
    let out = Command::new(SDM).arg("--version").output().unwrap();
    assert!(out.status.success());
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), concat!("sdm ", env!("CARGO_PKG_VERSION")));
}

#[test]
fn native_host_preserves_browser_pipes() {
    let data = tempfile::tempdir().unwrap();
    let mut child = Command::new(SDM)
        .arg("chrome-extension://test/")
        .env("SDM_DATA_DIR", data.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // An invalid request exercises framing and replies without starting the GUI.
    let message = b"{}";
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(&(message.len() as u32).to_ne_bytes()).unwrap();
    stdin.write_all(message).unwrap();
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let len = u32::from_ne_bytes(out.stdout[..4].try_into().unwrap()) as usize;
    assert_eq!(out.stdout.len(), 4 + len);
    let reply: serde_json::Value = serde_json::from_slice(&out.stdout[4..]).unwrap();
    assert_eq!(reply["ok"], false);
    assert!(reply["error"].as_str().unwrap().starts_with("bad message:"));
}
