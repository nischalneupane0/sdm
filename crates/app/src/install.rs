//! Desktop integration: registers SDM as the browsers' native-messaging host,
//! unpacks the bundled browser extension, and (on Linux) installs the
//! launcher entry and icons. `sdm --install` / `--uninstall` run all of it.

use serde_json::json;
use std::io;
use std::path::{Path, PathBuf};

pub const HOST_NAME: &str = "com.sdm.host";
/// Fixed ID(s) of the Chromium extension (unpacked local ID + published Chrome Web Store ID).
pub const CHROMIUM_EXTENSION_ID: &str = env!("SDM_EXTENSION_ID");
pub const CHROME_WEB_STORE_ID: &str = "lfadnbjagnoinfeampaijibgbapeddbh";
pub const CHROME_WEB_STORE_URL: &str = "https://chromewebstore.google.com/detail/lfadnbjagnoinfeampaijibgbapeddbh";
const CWS_UPDATE_URL: &str = "https://clients2.google.com/service/update2/crx";

#[derive(Clone, Debug)]
pub struct Browser {
    pub name: &'static str,
    /// The browser's profile root: if it exists, the browser has been used here.
    pub detect: PathBuf,
    /// Where its native-messaging manifests live.
    pub manifests: PathBuf,
}

#[cfg(target_os = "linux")]
pub fn browsers() -> Vec<Browser> {
    let home = dirs::home_dir().unwrap_or_default();
    let cfg = dirs::config_dir().unwrap_or_else(|| home.join(".config"));
    let chromium = |name, sub: &str| {
        let detect = cfg.join(sub);
        Browser { name, manifests: detect.join("NativeMessagingHosts"), detect }
    };
    vec![
        chromium("Google Chrome", "google-chrome"),
        chromium("Chromium", "chromium"),
        chromium("Brave", "BraveSoftware/Brave-Browser"),
        chromium("Brave Origin", "BraveSoftware/Brave-Origin"),
        chromium("Microsoft Edge", "microsoft-edge"),
        chromium("Vivaldi", "vivaldi"),
        chromium("Opera", "opera"),
    ]
}

#[cfg(target_os = "windows")]
pub fn browsers() -> Vec<Browser> {
    // Windows registers hosts in the registry; the manifest lives in our data dir.
    let dir = crate::ipc::data_dir();
    let b = |name| Browser { name, detect: dir.clone(), manifests: dir.clone() };
    vec![b("Google Chrome"), b("Microsoft Edge"), b("Brave")]
}

fn manifest_file(b: &Browser) -> PathBuf {
    let suffix = if cfg!(windows) { ".chromium" } else { "" };
    b.manifests.join(format!("{HOST_NAME}{suffix}.json"))
}

pub fn manifest_json(exe: &Path) -> serde_json::Value {
    let origins: Vec<String> = CHROMIUM_EXTENSION_ID
        .split([',', '\n', '\r', ' ', '\t'])
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("chrome-extension://{id}/"))
        .collect();
    json!({
        "name": HOST_NAME,
        "description": "SDM download manager",
        "path": exe,
        "type": "stdio",
        "allowed_origins": origins,
    })
}

/// Register `exe` (the sdm binary) as native host with every Chromium browser found.
/// Returns the names configured.
pub fn install_native_host(exe: &Path) -> io::Result<Vec<String>> {
    let mut done = Vec::new();
    for b in browsers() {
        if cfg!(not(windows)) && !b.detect.exists() {
            continue;
        }
        std::fs::create_dir_all(&b.manifests)?;
        let file = manifest_file(&b);
        std::fs::write(&file, serde_json::to_vec_pretty(&manifest_json(exe))?)?;
        #[cfg(windows)]
        register_windows(&b, &file)?;
        done.push(b.name.to_string());
    }
    #[cfg(windows)]
    let _ = register_windows_uninstall(exe);
    let _ = install_external_extensions();
    Ok(done)
}

pub fn uninstall_native_host() -> Vec<String> {
    let removed: Vec<String> = browsers()
        .into_iter()
        .filter(|b| {
            let file_ok = std::fs::remove_file(manifest_file(b)).is_ok();
            #[cfg(windows)]
            let reg_ok = unregister_windows(b);
            #[cfg(not(windows))]
            let reg_ok = false;
            file_ok || reg_ok
        })
        .map(|b| b.name.to_string())
        .collect();
    uninstall_external_extensions();
    #[cfg(windows)]
    unregister_windows_uninstall();
    removed
}

pub fn external_extension_json() -> serde_json::Value {
    json!({ "external_update_url": CWS_UPDATE_URL })
}

#[cfg(target_os = "linux")]
fn linux_external_extension_dirs(browser_name: &str) -> &'static [&'static str] {
    match browser_name {
        "Google Chrome" => &["/usr/share/google-chrome/extensions", "/opt/google/chrome/extensions"],
        "Chromium" => &["/usr/share/chromium/extensions"],
        "Brave" => &["/opt/brave.com/brave/extensions"],
        "Brave Origin" => &["/opt/brave.com/brave-origin/extensions"],
        "Microsoft Edge" => &["/usr/share/microsoft-edge/extensions"],
        "Vivaldi" => &["/opt/vivaldi/extensions"],
        "Opera" => &["/usr/share/opera/extensions"],
        _ => &[],
    }
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, PartialEq, Eq)]
enum ExternalExtensionAction {
    Provision(PathBuf),
    WebStoreFallback,
}

#[cfg(target_os = "linux")]
fn has_extension_in_profiles(detect: &Path, ext_id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(detect) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let path = entry.path();
        path.is_dir() && path.join("Extensions").join(ext_id).is_dir()
    })
}

/// Returns true if any browser profile previously manually removed `ext_id`, causing Chromium
/// to ignore external `.json` provisioning until installed explicitly from Chrome Web Store.
#[cfg(target_os = "linux")]
fn has_external_uninstall(detect: &Path, ext_id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(detect) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let prefs = entry.path().join("Preferences");
        let Ok(text) = std::fs::read_to_string(&prefs) else {
            return false;
        };
        if !text.contains(ext_id) {
            return false;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
            return false;
        };
        val.get("extensions")
            .and_then(|e| e.get("external_uninstalls"))
            .and_then(|u| u.as_array())
            .is_some_and(|arr| arr.iter().any(|x| x.as_str() == Some(ext_id)))
    })
}

#[cfg(target_os = "linux")]
fn pending_external_extension_action_for<P: AsRef<Path>>(
    detect: &Path,
    ext_dirs: &[P],
    ext_id: &str,
) -> Option<ExternalExtensionAction> {
    if !detect.exists() || has_extension_in_profiles(detect, ext_id) {
        return None;
    }
    if has_external_uninstall(detect, ext_id) {
        return Some(ExternalExtensionAction::WebStoreFallback);
    }
    let file_name = format!("{ext_id}.json");
    if ext_dirs.iter().any(|dir| dir.as_ref().join(&file_name).is_file()) {
        return None;
    }
    ext_dirs
        .iter()
        .map(AsRef::as_ref)
        .find(|dir| dir.parent().is_some_and(Path::exists))
        .map(|dir| ExternalExtensionAction::Provision(dir.join(&file_name)))
}

/// Detected Linux browsers whose published Chrome Web Store extension is missing, along with
/// whether it can be system-provisioned or requires direct Chrome Web Store install.
#[cfg(target_os = "linux")]
fn pending_external_extension_targets() -> Vec<(&'static str, ExternalExtensionAction)> {
    browsers()
        .into_iter()
        .filter_map(|b| {
            let dirs = linux_external_extension_dirs(b.name);
            pending_external_extension_action_for(&b.detect, dirs, CHROME_WEB_STORE_ID).map(|a| (b.name, a))
        })
        .collect()
}

/// Print `<browser>\t<target_json_path|webstore>` lines for browsers needing extension setup.
pub fn print_external_extension_targets() {
    #[cfg(target_os = "linux")]
    for (name, action) in pending_external_extension_targets() {
        match action {
            ExternalExtensionAction::Provision(path) => println!("{name}\t{}", path.display()),
            ExternalExtensionAction::WebStoreFallback => println!("{name}\twebstore"),
        }
    }
}

/// Provision the published Chrome Web Store extension for detected Chromium browsers
/// where supported without elevation (Windows HKCU) or when running privileged (Linux system dirs).
pub fn install_external_extensions() -> Vec<String> {
    let mut provisioned = Vec::new();
    #[cfg(target_os = "linux")]
    {
        let Ok(body) = serde_json::to_vec_pretty(&external_extension_json()) else {
            return provisioned;
        };
        for b in browsers().into_iter().filter(|b| b.detect.exists()) {
            for dir in linux_external_extension_dirs(b.name).iter().map(Path::new) {
                let Some(parent) = dir.parent() else { continue };
                if !parent.exists() {
                    continue;
                }
                if std::fs::create_dir_all(dir).is_ok()
                    && std::fs::write(dir.join(format!("{CHROME_WEB_STORE_ID}.json")), &body).is_ok()
                {
                    provisioned.push(b.name.to_string());
                    break;
                }
            }
        }
    }
    #[cfg(windows)]
    {
        for b in browsers() {
            let key = windows_ext_reg_key(&b);
            if reg_add(&key, Some("update_url"), "REG_SZ", CWS_UPDATE_URL).is_ok() {
                provisioned.push(b.name.to_string());
            }
        }
    }
    provisioned
}

pub fn uninstall_external_extensions() {
    #[cfg(target_os = "linux")]
    for b in browsers() {
        for dir in linux_external_extension_dirs(b.name).iter().map(Path::new) {
            let _ = std::fs::remove_file(dir.join(format!("{CHROME_WEB_STORE_ID}.json")));
        }
    }
    #[cfg(windows)]
    for b in browsers() {
        reg_delete(&windows_ext_reg_key(&b));
    }
}

/// Map a detected browser to `yt-dlp`'s `--cookies-from-browser` identifier.
pub fn ytdlp_browser_key(b: &Browser) -> &'static str {
    match b.name {
        "Google Chrome" => "chrome",
        "Chromium" => "chromium",
        "Brave" | "Brave Origin" => "brave",
        "Microsoft Edge" => "edge",
        "Vivaldi" => "vivaldi",
        "Opera" => "opera",
        _ => "chrome",
    }
}

/// Browsers detected on this machine as `(display_name, yt-dlp browser key)`.
pub fn cookie_browsers() -> Vec<(&'static str, &'static str)> {
    browsers()
        .into_iter()
        .filter(|b| cfg!(windows) || b.detect.exists())
        .map(|b| (b.name, ytdlp_browser_key(&b)))
        .collect()
}

/// Is the host registered with at least one installed browser?
pub fn is_installed() -> bool {
    browsers().iter().any(|b| manifest_file(b).exists())
}

#[cfg(windows)]
fn windows_host_reg_key(b: &Browser) -> String {
    match b.name {
        "Microsoft Edge" => format!("HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\{HOST_NAME}"),
        "Brave" => format!("HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\{HOST_NAME}"),
        _ => format!("HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"),
    }
}

#[cfg(windows)]
fn windows_ext_reg_key(b: &Browser) -> String {
    match b.name {
        "Microsoft Edge" => format!("HKCU\\Software\\Microsoft\\Edge\\Extensions\\{CHROME_WEB_STORE_ID}"),
        "Brave" => format!("HKCU\\Software\\BraveSoftware\\Brave-Browser\\Extensions\\{CHROME_WEB_STORE_ID}"),
        _ => format!("HKCU\\Software\\Google\\Chrome\\Extensions\\{CHROME_WEB_STORE_ID}"),
    }
}

#[cfg(windows)]
const WIN_UNINSTALL_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\SDM";

#[cfg(windows)]
fn reg_add(key: &str, name: Option<&str>, kind: &str, val: &str) -> io::Result<()> {
    let mut cmd = std::process::Command::new("reg");
    cmd.args(["add", key]);
    match name {
        Some(n) => {
            cmd.args(["/v", n]);
        }
        None => {
            cmd.arg("/ve");
        }
    }
    let st = cmd.args(["/t", kind, "/d", val, "/f"]).status()?;
    if st.success() { Ok(()) } else { Err(io::Error::other("reg add failed")) }
}

#[cfg(windows)]
fn reg_delete(key: &str) -> bool {
    std::process::Command::new("reg").args(["delete", key, "/f"]).status().is_ok_and(|s| s.success())
}

#[cfg(windows)]
fn register_windows(b: &Browser, manifest: &Path) -> io::Result<()> {
    reg_add(&windows_host_reg_key(b), None, "REG_SZ", &manifest.to_string_lossy())
}

#[cfg(windows)]
fn unregister_windows(b: &Browser) -> bool {
    reg_delete(&windows_host_reg_key(b))
}

#[cfg(windows)]
fn register_windows_uninstall(exe: &Path) -> io::Result<()> {
    let exe_str = exe.to_string_lossy();
    let dir_str = exe.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    reg_add(WIN_UNINSTALL_KEY, Some("DisplayName"), "REG_SZ", "Smart Download Manager")?;
    reg_add(WIN_UNINSTALL_KEY, Some("DisplayVersion"), "REG_SZ", crate::ipc::VERSION)?;
    reg_add(WIN_UNINSTALL_KEY, Some("Publisher"), "REG_SZ", "SDM")?;
    reg_add(WIN_UNINSTALL_KEY, Some("DisplayIcon"), "REG_SZ", &format!("{exe_str},0"))?;
    reg_add(WIN_UNINSTALL_KEY, Some("InstallLocation"), "REG_SZ", &dir_str)?;
    reg_add(WIN_UNINSTALL_KEY, Some("UninstallString"), "REG_SZ", &format!("\"{exe_str}\" --uninstall"))?;
    reg_add(WIN_UNINSTALL_KEY, Some("NoModify"), "REG_DWORD", "1")?;
    reg_add(WIN_UNINSTALL_KEY, Some("NoRepair"), "REG_DWORD", "1")?;
    Ok(())
}

#[cfg(windows)]
fn unregister_windows_uninstall() {
    let _ = reg_delete(WIN_UNINSTALL_KEY);
}

#[cfg(windows)]
fn remove_from_user_path(dir: &Path) {
    let target = dir.to_string_lossy().into_owned();
    let script = format!(
        "$d = '{}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); \
         if ($p) {{ $n = (($p -split ';') | Where-Object {{ $_ -and $_ -ne $d }}) -join ';'; \
         [Environment]::SetEnvironmentVariable('Path', $n, 'User') }}",
        target.replace('\'', "''")
    );
    let _ = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .status();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UninstallOutcome {
    Removed,
    NeedsSystemPackageRemoval,
}

fn is_dev_target_exe(exe: &Path) -> bool {
    let mut prev = None;
    for comp in exe.components() {
        let s = comp.as_os_str().to_string_lossy();
        if prev == Some("target") && (s == "debug" || s == "release") {
            return true;
        }
        prev = Some(if s == "target" { "target" } else { "" });
    }
    false
}

fn is_packaging_lib_layout(exe: &Path) -> Option<(PathBuf, PathBuf)> {
    let lib_sdm = exe.parent()?;
    if lib_sdm.file_name()?.to_str()? != "sdm" {
        return None;
    }
    let lib_dir = lib_sdm.parent()?;
    if lib_dir.file_name()?.to_str()? != "lib" {
        return None;
    }
    let prefix = lib_dir.parent()?;
    Some((prefix.join("bin").join("sdm"), lib_sdm.to_path_buf()))
}

fn remove_installed_exe(exe: &Path, self_delete: bool) -> UninstallOutcome {
    if is_dev_target_exe(exe) {
        return UninstallOutcome::Removed;
    }

    if let Some((bin_link, lib_sdm)) = is_packaging_lib_layout(exe) {
        if std::fs::symlink_metadata(&bin_link).is_ok_and(|m| m.file_type().is_symlink())
            && let Err(e) = std::fs::remove_file(&bin_link)
            && e.kind() == io::ErrorKind::PermissionDenied
        {
            return UninstallOutcome::NeedsSystemPackageRemoval;
        }
        let res = if self_delete {
            self_replace::self_delete_outside_path(&lib_sdm)
        } else {
            std::fs::remove_file(exe)
        };
        if let Err(e) = res {
            return if e.kind() == io::ErrorKind::PermissionDenied {
                UninstallOutcome::NeedsSystemPackageRemoval
            } else {
                UninstallOutcome::Removed
            };
        }
        let _ = std::fs::remove_dir_all(&lib_sdm);
        return UninstallOutcome::Removed;
    }

    #[cfg(windows)]
    if let Some(dir) = exe.parent()
        && dir.file_name().and_then(|s| s.to_str()).is_some_and(|n| n.eq_ignore_ascii_case("sdm"))
    {
        remove_from_user_path(dir);
        let res = if self_delete {
            self_replace::self_delete_outside_path(dir)
        } else {
            std::fs::remove_file(exe)
        };
        if res.is_ok() {
            let _ = std::fs::remove_dir_all(dir);
        }
        return UninstallOutcome::Removed;
    }

    let res = if self_delete {
        self_replace::self_delete_at(exe)
    } else {
        std::fs::remove_file(exe)
    };
    if let Err(e) = res
        && e.kind() == io::ErrorKind::PermissionDenied
    {
        return UninstallOutcome::NeedsSystemPackageRemoval;
    }
    UninstallOutcome::Removed
}

/// Remove every SDM component: desktop integration, browser native hosts (and Windows ARP entry),
/// the entire data/config directory (`settings.json`, `downloads.json`, `tools/`, `extension/`),
/// and the installed binary. Downloaded user files in Downloads are left untouched.
pub fn uninstall_completely(data_dir: &Path, exe: Option<&Path>) -> UninstallOutcome {
    uninstall_desktop();
    uninstall_native_host();
    let _ = std::fs::remove_dir_all(data_dir);
    match exe {
        Some(p) => remove_installed_exe(p, true),
        None => UninstallOutcome::Removed,
    }
}

// ---- bundled extension -------------------------------------------------------

macro_rules! bundled {
    ($($path:literal),* $(,)?) => {
        &[$(($path, include_bytes!(concat!("../../../extension/", $path)) as &[u8])),*]
    };
}

const COMMON_FILES: &[(&str, &[u8])] = bundled!(
    "common.js",
    "content.js",
    "background.js",
    "popup.html",
    "popup.js",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
);
const MANIFEST_CHROMIUM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/manifest.chromium.json"));

fn write_if_changed(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if std::fs::read(path).is_ok_and(|old| old == bytes) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes)
}

/// Write the Chromium extension folder under `base/chromium` (and remove any stale legacy `firefox/` dir).
pub fn extract_extension(base: &Path) -> io::Result<PathBuf> {
    let _ = std::fs::remove_dir_all(base.join("firefox"));
    let dir = base.join("chromium");
    for (name, bytes) in COMMON_FILES {
        write_if_changed(&dir.join(name), bytes)?;
    }
    write_if_changed(&dir.join("manifest.json"), MANIFEST_CHROMIUM)?;
    Ok(dir)
}

// ---- launcher entry (Linux) ----------------------------------------------------

#[cfg(target_os = "linux")]
mod desktop {
    use std::io;
    use std::path::{Path, PathBuf};

    const DESKTOP: &str = include_str!("../../../packaging/sdm.desktop");
    const SVG: &[u8] = include_bytes!("../../../packaging/icons/sdm.svg");
    macro_rules! pngs {
        ($($s:literal),*) => { &[$(($s, include_bytes!(concat!("../../../packaging/icons/sdm-", $s, ".png")) as &[u8])),*] };
    }
    const PNGS: &[(&str, &[u8])] = pngs!("16", "32", "48", "64", "128", "256", "512");

    fn share() -> PathBuf {
        dirs::data_dir().unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"))
    }

    fn files() -> Vec<PathBuf> {
        let (s, icons) = (share(), share().join("icons/hicolor"));
        let mut v = vec![s.join("applications/sdm.desktop"), icons.join("scalable/apps/sdm.svg")];
        v.extend(PNGS.iter().map(|(n, _)| icons.join(format!("{n}x{n}/apps/sdm.png"))));
        v
    }

    fn refresh() {
        let s = share();
        let _ = std::process::Command::new("update-desktop-database").arg(s.join("applications")).status();
        let _ = std::process::Command::new("gtk-update-icon-cache").args(["-q", "-t"]).arg(s.join("icons/hicolor")).status();
    }

    pub fn install(exe: &Path) -> io::Result<()> {
        let files = files();
        // Absolute Exec so the launcher works even when ~/.local/bin is not on the desktop's PATH.
        let entry: String = DESKTOP
            .lines()
            .map(|l| if l.starts_with("Exec=") { format!("Exec=\"{}\" %U\n", exe.display()) } else { format!("{l}\n") })
            .collect();
        let contents = [entry.as_bytes(), SVG].into_iter().chain(PNGS.iter().map(|(_, b)| *b));
        for (path, bytes) in files.iter().zip(contents) {
            std::fs::create_dir_all(path.parent().unwrap())?;
            std::fs::write(path, bytes)?;
        }
        refresh();
        Ok(())
    }

    pub fn uninstall() {
        for f in files() {
            let _ = std::fs::remove_file(f);
        }
        refresh();
    }
}

#[cfg(target_os = "linux")]
fn remove_ext_from_gsettings_list(cur: &str, uuid: &str) -> Option<String> {
    let trimmed = cur.trim();
    if !trimmed.contains(uuid) {
        return None;
    }
    let inner = trimmed.strip_prefix('[')?.strip_suffix(']')?;
    let kept: Vec<&str> = inner
        .split(',')
        .map(str::trim)
        .filter(|entry| {
            let unquoted = entry.trim_matches(|c| c == '\'' || c == '"');
            !entry.is_empty() && unquoted != uuid
        })
        .collect();
    Some(format!("[{}]", kept.join(", ")))
}

#[cfg(target_os = "linux")]
fn remove_ext_gsettings_key(key: &str, uuid: &str) {
    use std::process::Stdio;
    let Ok(out) = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.shell", key])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return;
    };
    if !out.status.success() {
        return;
    }
    let cur = String::from_utf8_lossy(&out.stdout);
    if let Some(updated) = remove_ext_from_gsettings_list(&cur, uuid) {
        let _ = std::process::Command::new("gsettings")
            .args(["set", "org.gnome.shell", key, &updated])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Remove any previously installed GNOME Shell top-bar indicator extension and status file.
#[cfg(target_os = "linux")]
pub fn cleanup_legacy_gnome_extension() {
    use std::process::Stdio;
    const UUID: &str = "sdm-indicator@rohityadav-sas";
    let _ = std::process::Command::new("gnome-extensions")
        .args(["disable", UUID])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = std::process::Command::new("gnome-extensions")
        .args(["uninstall", UUID])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if let Some(dir) = dirs::data_local_dir().map(|d| d.join("gnome-shell/extensions").join(UUID)) {
        let _ = std::fs::remove_dir_all(dir);
    }
    remove_ext_gsettings_key("enabled-extensions", UUID);
    remove_ext_gsettings_key("disabled-extensions", UUID);
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|d| !d.is_empty()) {
        let _ = std::fs::remove_file(PathBuf::from(dir).join("sdm-status.json"));
    }
    let user = std::env::var("USER").unwrap_or_else(|_| "user".into());
    let _ = std::fs::remove_file(format!("/tmp/sdm-status-{user}.json"));
}

/// Launcher entry + icons (Linux only; other systems have no such thing for a bare binary).
pub fn install_desktop(exe: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        desktop::install(exe)?;
        cleanup_legacy_gnome_extension();
    }
    let _ = exe;
    Ok(())
}

pub fn uninstall_desktop() {
    #[cfg(target_os = "linux")]
    {
        desktop::uninstall();
        cleanup_legacy_gnome_extension();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uninstall_wipes_data_and_lib_layout() {
        let root = std::env::temp_dir().join(format!("sdm-uninstall-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let data = root.join("config");
        let bin_dir = root.join("prefix/bin");
        let lib_sdm = root.join("prefix/lib/sdm");
        std::fs::create_dir_all(data.join("tools")).unwrap();
        std::fs::create_dir_all(data.join("extension/chromium")).unwrap();
        std::fs::write(data.join("settings.json"), b"{}").unwrap();
        std::fs::write(data.join("downloads.json"), b"[]").unwrap();
        std::fs::write(data.join("tools/yt-dlp"), b"bin").unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&lib_sdm).unwrap();
        let exe = lib_sdm.join("sdm");
        std::fs::write(&exe, b"sdm-bin").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&exe, bin_dir.join("sdm")).unwrap();

        assert!(is_dev_target_exe(Path::new("/home/u/sdm/target/release/sdm")));
        assert!(!is_dev_target_exe(&exe));
        assert_eq!(remove_installed_exe(&exe, false), UninstallOutcome::Removed);
        assert!(!exe.exists());
        assert!(!lib_sdm.exists());
        #[cfg(unix)]
        assert!(!bin_dir.join("sdm").exists());

        std::fs::remove_dir_all(&data).unwrap();
        assert!(!data.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn bundled_extension_manifests_use_workspace_version() {
        let root = std::env::temp_dir().join(format!("sdm-ext-ver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cr = extract_extension(&root).unwrap();
        let needle = format!("\"version\": \"{}\"", env!("CARGO_PKG_VERSION"));
        assert!(std::fs::read_to_string(cr.join("manifest.json")).unwrap().contains(&needle));
        assert!(cr.join("content.js").exists());
        let host = manifest_json(Path::new("/usr/bin/sdm"));
        let origins = host["allowed_origins"].as_array().unwrap();
        assert!(origins.iter().any(|v| v.as_str().unwrap().contains(CHROME_WEB_STORE_ID)));
        assert_eq!(external_extension_json()["external_update_url"], CWS_UPDATE_URL);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pending_external_extension_target_checks_profiles_and_system_dirs() {
        let root = std::env::temp_dir().join(format!("sdm-ext-target-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let detect = root.join("config/google-chrome");
        let sys_parent_missing = root.join("missing/chrome");
        let sys_parent_ok = root.join("usr/share/google-chrome");
        let sys_dir_missing = sys_parent_missing.join("extensions");
        let sys_dir_ok = sys_parent_ok.join("extensions");
        let dirs = [&sys_dir_missing, &sys_dir_ok];

        // Browser not detected yet -> nothing pending.
        assert_eq!(pending_external_extension_action_for(&detect, &dirs, CHROME_WEB_STORE_ID), None);

        // Browser profile exists, extension absent -> picks first existing parent dir.
        std::fs::create_dir_all(detect.join("Default")).unwrap();
        std::fs::create_dir_all(&sys_parent_ok).unwrap();
        assert_eq!(
            pending_external_extension_action_for(&detect, &dirs, CHROME_WEB_STORE_ID),
            Some(ExternalExtensionAction::Provision(
                sys_dir_ok.join(format!("{CHROME_WEB_STORE_ID}.json"))
            ))
        );

        // Once system JSON exists -> nothing pending.
        std::fs::create_dir_all(&sys_dir_ok).unwrap();
        let json_path = sys_dir_ok.join(format!("{CHROME_WEB_STORE_ID}.json"));
        std::fs::write(&json_path, b"{}").unwrap();
        assert_eq!(pending_external_extension_action_for(&detect, &dirs, CHROME_WEB_STORE_ID), None);

        // If user previously removed the external extension in browser Preferences -> Web Store fallback.
        std::fs::write(
            detect.join("Default/Preferences"),
            serde_json::to_vec(&json!({
                "extensions": { "external_uninstalls": [CHROME_WEB_STORE_ID] }
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            pending_external_extension_action_for(&detect, &dirs, CHROME_WEB_STORE_ID),
            Some(ExternalExtensionAction::WebStoreFallback)
        );

        // If extension is later installed in a user profile -> nothing pending even with prior external_uninstalls.
        std::fs::remove_file(&json_path).unwrap();
        std::fs::create_dir_all(detect.join("Profile 1/Extensions").join(CHROME_WEB_STORE_ID)).unwrap();
        assert_eq!(pending_external_extension_action_for(&detect, &dirs, CHROME_WEB_STORE_ID), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn removes_legacy_gnome_extension_from_gsettings_list() {
        const UUID: &str = "sdm-indicator@rohityadav-sas";
        assert_eq!(remove_ext_from_gsettings_list("['other@ext', 'third@ext']", UUID), None);
        assert_eq!(
            remove_ext_from_gsettings_list("['sdm-indicator@rohityadav-sas']", UUID).as_deref(),
            Some("[]")
        );
        assert_eq!(
            remove_ext_from_gsettings_list("['a@b', 'sdm-indicator@rohityadav-sas', 'c@d']", UUID).as_deref(),
            Some("['a@b', 'c@d']")
        );
        assert_eq!(
            remove_ext_from_gsettings_list("['sdm-indicator@rohityadav-sas', 'c@d']", UUID).as_deref(),
            Some("['c@d']")
        );
    }
}
