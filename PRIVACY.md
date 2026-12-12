# Privacy Policy for SDM Download Capture

**Effective Date:** December 13, 2026

**SDM Download Capture** is the companion browser extension for the local **Smart Download Manager (SDM)** desktop application. Your privacy is central to its design.

## Data Collection and Sharing

- **No remote collection:** SDM Download Capture does **not** collect, store, sell, or transmit your personal information, browsing history, downloads, or cookies to any remote server, third party, analytics provider, or ad network.
- **Local-only processing:** All extension data stays strictly on your device and communicates solely with the local SDM desktop application (`com.sdm.host`) via your browser's Native Messaging API when you download a file or click the extension on a media page.

## Browser Permissions Explained

- **`downloads`**: Detects started browser downloads so they can be handed over cleanly to SDM (and skips browser-handled saves such as images, HTML pages, and PDFs).
- **`nativeMessaging`**: Communicates locally with your installed SDM desktop binary (`com.sdm.host`) to start downloads, test connection status, and check supported video extractors.
- **`cookies`**: Reads cookies only for the specific download or video URL being sent to SDM (never in Incognito/Private windows) so authenticated downloads succeed locally in SDM.
- **`storage`**: Stores your local extension preferences (capture toggle, minimum file size threshold) and local video-extractor cache (`chrome.storage.local`).
- **`contextMenus`**: Adds the **"Download with SDM"** right-click menu item for links and media.
- **`activeTab` & `<all_urls>`**: Reads the active tab URL when you click the toolbar icon or trigger downloads, and enables direct-link / `<a download>` capture across websites. No page content is scraped or uploaded.

## Incognito / Private Browsing

When running in Incognito or Private windows, download capture is skipped so browser history and cookies are never forwarded to SDM. Explicitly triggered toolbar actions in Incognito omit cookies.

## Contact

Source code and issue tracker: <https://github.com/rohityadav-sas/sdm>
