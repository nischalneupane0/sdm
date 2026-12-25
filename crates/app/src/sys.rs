//! Small OS integrations: open files/folders and desktop notifications.
use std::path::Path;
use std::process::{Command, Stdio};

/// Start a helper program without waiting for it, but reap it once it exits
/// (otherwise every call would leave a zombie process behind).
fn spawn(mut c: Command) {
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Ok(mut child) = c.spawn() {
        std::thread::spawn(move || child.wait());
    }
}

pub fn open(path: &Path) {
    let program = if cfg!(windows) { "explorer" } else { "xdg-open" };
    let mut c = Command::new(program);
    c.arg(path);
    spawn(c);
}

/// Reveal `path` selected inside the system file manager when supported.
pub fn reveal(path: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let p = path.to_string_lossy().replace('/', "\\");
        let p = p.strip_prefix(r"\\?\").unwrap_or(&p);
        let mut c = Command::new("explorer.exe");
        c.raw_arg(format!("/select,\"{p}\""));
        spawn(c);
    }
    #[cfg(target_os = "macos")]
    {
        let mut c = Command::new("open");
        c.arg("-R").arg(path);
        spawn(c);
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(parent) = path.parent() {
            open(parent);
        }
    }
}

#[cfg(target_os = "linux")]
fn escape_markup(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

pub fn notify(title: &str, body: &str) {
    #[cfg(target_os = "linux")]
    {
        let mut c = Command::new("notify-send");
        c.args(["--app-name=SDM", "--icon=sdm", "--", &escape_markup(title)]);
        if !body.is_empty() {
            c.arg(escape_markup(body));
        }
        spawn(c);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (title, body);
}
