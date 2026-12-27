<div align="center">

<img src="packaging/icons/sdm-128.png" alt="SDM App Icon" width="96" height="96">

![Smart Download Manager](assets/banner.svg)

<p>
  <img alt="Written in Rust" src="https://img.shields.io/badge/Written_in-Rust-1A5FB4?style=for-the-badge&logo=rust&logoColor=white">
  <img alt="Latest release" src="https://img.shields.io/github/v/release/nischalneupane0/sdm?style=for-the-badge&color=2563EB&logo=github&logoColor=white">
  <img alt="Platforms" src="https://img.shields.io/badge/Platform-Linux_%7C_Windows-0F315C?style=for-the-badge">
  <img alt="GPL-3.0 licensed" src="https://img.shields.io/badge/license-GPL--3.0-1F9D55?style=for-the-badge">
</p>

**A fast, minimal, multi-connection download manager with built-in YouTube & embedded web video support.**

[Features](#-features) · [Installation](#-installation) · [How to Use](#-how-to-use) · [Browser Extension (Load Unpacked)](#-browser-extension-load-unpacked) · [Shortcuts](#️-keyboard-shortcuts) · [Build from Source](#️-build-from-source) · [Architecture](#-architecture)

</div>

---

## ✨ Features

<table>
  <tr>
    <td width="50%">
      <h3>⚡ 32-Stream Parallel Engine</h3>
      <p>Saturates high-bandwidth links with up to 32 concurrent HTTP/1.1 range connections and 512 KiB positional write buffers.</p>
    </td>
    <td width="50%">
      <h3>🎬 Fast YouTube & Playlist Support</h3>
      <p>Pure-Rust InnerTube fast path prefers <code>ANDROID_VR</code> with fallback clients and IPv4 retry for instant format lookup, plus fast YouTube Mix & Playlist loading using your browser cookies.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <h3>🌐 Embedded Web Video Capture</h3>
      <p>Detects <code>HLS (.m3u8)</code>, <code>DASH (.mpd)</code>, and direct <code>MP4/WebM/MKV</code> streams inside any webpage or iframe, shows a crisp red count badge on the extension icon, and preserves the webpage title.</p>
    </td>
    <td width="50%">
      <h3>💾 Crash-Safe Resume & Best Quality</h3>
      <p>Persists byte-exact segment progress across restarts and automatically defaults to the highest available video & audio quality.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <h3>🎨 Minimal High-Contrast UI</h3>
      <p>Compact, centered Slint interface with crisp outer borders, video thumbnails in the download list, live speed sparkline, and <strong>System / Light / Dark</strong> themes.</p>
    </td>
    <td width="50%">
      <h3>🚀 Background & Self-Updating</h3>
      <p>Continues downloads when closed, highlights files directly in File Explorer (<code>explorer /select</code>), and supports one-click or CLI updates (<code>sdm -U</code>).</p>
    </td>
  </tr>
</table>

---

## 📦 Installation

### One-Click Direct Downloads

| Asset | Direct Download |
| :--- | :--- |
| **Windows (x64)** | [Download `sdm-windows-x86_64.exe`](https://github.com/nischalneupane0/sdm/releases/latest/download/sdm-windows-x86_64.exe) |
| **Linux (x64)** | [Download `sdm-linux-x86_64`](https://github.com/nischalneupane0/sdm/releases/latest/download/sdm-linux-x86_64) |
| **Browser Extension (Chrome / Edge / Brave)** | [Download `sdm-extension.zip`](https://github.com/nischalneupane0/sdm/releases/latest/download/sdm-extension.zip) |
| **All Release Files & Checksums** | [View Latest Release](https://github.com/nischalneupane0/sdm/releases/latest) |

### Quick Install (Windows PowerShell)

```powershell
irm https://raw.githubusercontent.com/nischalneupane0/sdm/main/scripts/install.ps1 | iex
```

### Quick Install (Linux)

```sh
curl -fsSL https://raw.githubusercontent.com/nischalneupane0/sdm/main/scripts/install.sh | sh
```

| Platform | Default Install Path |
| :--- | :--- |
| **Windows** | `%LOCALAPPDATA%\Programs\sdm\sdm.exe` |
| **Linux** | `~/.local/bin/sdm` |

---

## 🚀 How to Use

### 1. Direct File Downloads
- **Paste a link** into the top bar and click **Download** (or press <kbd>Ctrl</kbd> + <kbd>V</kbd> anywhere in the main window).
- **From your browser**: With the extension loaded, normal file downloads are captured and handed to SDM automatically.
- **From the terminal**:
  ```sh
  sdm "https://example.com/largefile.iso"
  ```

### 2. YouTube Videos, Playlists & Mixes
- Open a YouTube video (or playlist/Mix) and click the **SDM toolbar icon**, or paste the link into SDM.
- SDM uses a fast InnerTube path to load formats and tracks with thumbnails right away.
- The **best available quality** is pre-selected by default — just click **Download**.
- For personalised YouTube Mixes (`list=RD...`), open the link through the browser extension so your signed-in cookies are forwarded.

### 3. Embedded Web Videos (`HLS`, `DASH`, `MP4`)
1. Open the webpage containing an embedded video and press **Play** briefly so the browser loads the stream.
2. A **red circular count badge** appears in the bottom-right corner of the **SDM extension icon**.
3. Click the **SDM icon** to see **Videos on this page**, then click **Download** next to the stream (`HLS` / `DASH` / `MP4`).
4. SDM opens **Video Download Options** with the **webpage's title** (or `Untitled` if none is available) and downloads the full video at the best available quality.

### 4. Managing Downloads & Appearance
- **Show in Folder**: Click the folder icon on any row to locate and highlight the file in Windows File Explorer.
- **Open file**: Double-click any completed download.
- **Theme**: Open **Preferences** (<kbd>Ctrl</kbd> + <kbd>,</kbd>) → **Appearance → Theme** to switch between **System**, **Light**, and **Dark**.
- **Updates**: Run `sdm --update` (or `sdm -U`), or go to **Preferences → About & Updates → Check for Updates**.

---

## 🧩 Browser Extension (Load Unpacked)

Download the pre-packaged extension zip with a single click: **[`sdm-extension.zip`](https://github.com/nischalneupane0/sdm/releases/latest/download/sdm-extension.zip)** (or use the [`sdm_extension/`](sdm_extension) folder directly from this repository).

1. **Download & extract** [`sdm-extension.zip`](https://github.com/nischalneupane0/sdm/releases/latest/download/sdm-extension.zip) into a permanent folder (keep that folder where it is so the browser doesn't lose the extension).
2. Open your browser's **Extensions** page:
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`
3. Turn on **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the extracted folder (the one containing `manifest.json`).
5. Open **SDM → Browser Extension** and click **Link Browsers** / **Re-link Browsers** if the popup shows **Offline**.
6. Pin the **SDM** icon to your toolbar for one-click access.
7. *(Optional)* Disable or remove any older Chrome Web Store copy so downloads aren't intercepted twice.

> **Updating the unpacked extension:** After pulling or replacing files inside `sdm_extension/`, open `chrome://extensions` and click the **Reload** icon on **SDM Download Capture**.

*(You can also install from the [Chrome Web Store](https://chromewebstore.google.com/detail/lfadnbjagnoinfeampaijibgbapeddbh) if you prefer store-managed updates.)*

See [PRIVACY.md](PRIVACY.md) for the extension privacy policy.

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>Ctrl</kbd> + <kbd>V</kbd> | Paste URL(s) from clipboard and start downloading |
| <kbd>Ctrl</kbd> + <kbd>N</kbd> | Open the **New Download** dialog |
| <kbd>Ctrl</kbd> + <kbd>,</kbd> | Open **Preferences** |
| <kbd>Ctrl</kbd> + <kbd>Q</kbd> | Pause active transfers and quit |
| **Double-click** | Open a completed file with the system default handler |

---

## 🛠️ Build from Source

### Prerequisites

- **Rust toolchain** (1.95+): `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`
- **Linux system packages**:
  - **Fedora / RHEL**: `sudo dnf install gcc fontconfig-devel`
  - **Ubuntu / Debian**: `sudo apt install build-essential libfontconfig1-dev`
  - **Arch Linux**: `sudo pacman -S base-devel fontconfig`

### Compile & Install Locally

```sh
git clone https://github.com/nischalneupane0/sdm.git
cd sdm
cargo build --release -p sdm-app --bin sdm
```

- **Windows**: Copy `target\release\sdm.exe` to `%LOCALAPPDATA%\Programs\sdm\sdm.exe` and run `sdm.exe --install`.
- **Linux**: Run `packaging/install.sh`.
- **Uninstall**: Open **Preferences** → **About & Updates** → **Uninstall SDM**.

---

## 🏗️ Architecture

```text
sdm/
├── crates/engine    # HTTP/1.1 multi-range engine, dynamic splitting & rate limiter
├── crates/app       # `sdm` binary: Slint UI, InnerTube fast path, yt-dlp/ffmpeg integration, IPC
├── crates/testkit   # Shared test support
└── sdm_extension/   # Chromium extension (manifest v3) source & unit tests
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for a deep dive into the segment-stealing algorithm, IPC protocol, and testing harness.

---

## 📄 License

Copyright © 2026 Rohit Yadav. Released under the [GNU General Public License v3.0](LICENSE).

<div align="center">

![Footer](assets/footer.svg)

</div>
