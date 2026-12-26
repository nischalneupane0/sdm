'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// ---- a tiny fake of the Chrome (callback style) extension API --------------
function makeChrome(opts = {}) {
  const calls = { events: [], native: [], pause: [], resume: [], cancel: [], erase: [], cookies: [] };
  const store = Object.assign({}, opts.storage || {});
  const erased = new Set();
  const chrome = {
    runtime: {
      id: 'test-id',
      lastError: null,
      sendNativeMessage(host, msg, cb) {
        calls.events.push('native');
        calls.native.push({ host, msg });
        setImmediate(() => {
          if (opts.nativeError) { chrome.runtime.lastError = { message: opts.nativeError }; cb(undefined); chrome.runtime.lastError = null; }
          else cb(opts.reply || { ok: true, version: '0.7.0' });
        });
      },
    },
    storage: { local: {
      get(defaults, cb) { cb(Object.assign({}, defaults, store)); },
      set(patch, cb) { Object.assign(store, patch); cb && cb(); },
    } },
    cookies: { getAll(q, cb) { calls.cookies.push(q); cb(opts.cookies || []); } },
    downloads: {
      pause(id, cb) { calls.events.push('pause'); calls.pause.push(id); cb(); },
      resume(id, cb) { calls.events.push('resume'); calls.resume.push(id); cb(); },
      cancel(id, cb) { calls.events.push('cancel'); calls.cancel.push(id); cb(); },
      search(q, cb) { cb(erased.has(q.id) ? [] : [{ id: q.id, danger: opts.danger || 'safe' }]); },
      erase(q, cb) {
        calls.events.push('erase');
        calls.erase.push(q);
        if (!opts.stickyEraseUntil || calls.erase.length >= opts.stickyEraseUntil) erased.add(q.id);
        cb([q.id]);
      },
    },
  };
  return { chrome, calls, store };
}

function load(opts) {
  const env = makeChrome(opts);
  global.chrome = env.chrome;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'TestAgent/1.0' }, configurable: true, writable: true });
  delete require.cache[require.resolve('../common.js')];
  const V = require('../common.js');
  return Object.assign({ V }, env);
}

test('hands an http download to SDM, cancels, and erases the browser entry', async () => {
  const { V, calls, store } = load({ cookies: [{ name: 'sid', value: 'abc' }, { name: 'x', value: '1' }] });
  const ok = await V.captureDownload({ id: 7, url: 'https://example.com/file.zip', referrer: 'https://example.com/page', filename: '/home/u/Downloads/file.zip', fileSize: 5000000, mime: 'application/zip' }, { eraseDelayMs: 0 });
  assert.equal(ok, true);
  assert.equal(calls.native.length, 1);
  const m = calls.native[0];
  assert.equal(m.host, 'com.sdm.host');
  assert.equal(m.msg.type, 'add');
  assert.equal(m.msg.url, 'https://example.com/file.zip');
  assert.equal(m.msg.headers.Cookie, 'sid=abc; x=1');
  assert.equal(m.msg.headers.Referer, 'https://example.com/page');
  assert.equal(m.msg.headers['User-Agent'], 'TestAgent/1.0');
  assert.equal(m.msg.filename, 'file.zip');
  assert.equal(m.msg.intercept, true);
  assert.equal(m.msg.verified, true);
  assert.deepEqual(calls.pause, [7]);
  assert.deepEqual(calls.resume, []);
  assert.deepEqual(calls.cancel, [7]);
  assert.deepEqual(calls.erase, [{ id: 7 }]);
  assert.deepEqual(calls.events, ['pause', 'native', 'cancel', 'erase']);
  assert.equal(store.lastStatus.ok, true);
});

test('never cancels the browser download when SDM is unreachable', async () => {
  const { V, calls, store } = load({ nativeError: 'Specified native messaging host not found.' });
  const ok = await V.captureDownload({ id: 1, url: 'https://example.com/a.iso' });
  assert.equal(ok, false);
  assert.deepEqual(calls.pause, [1]);
  assert.deepEqual(calls.resume, [1]);
  assert.deepEqual(calls.cancel, []);
  assert.deepEqual(calls.erase, []);
  assert.equal(store.lastStatus.ok, false);
  assert.match(store.lastStatus.error, /not found/);
});

test('never cancels when SDM answers with an error', async () => {
  const { V, calls, store } = load({ reply: { ok: false, error: 'Not a web link' } });
  assert.equal(await V.captureDownload({ id: 2, url: 'https://example.com/a.iso' }), false);
  assert.deepEqual(calls.pause, [2]);
  assert.deepEqual(calls.resume, [2]);
  assert.deepEqual(calls.cancel, []);
  assert.equal(store.lastStatus.error, 'Not a web link');
});

test('leaves blob:, data:, file: and local Service Worker decrypt downloads to the browser', async () => {
  const { V, calls } = load();
  for (const url of [
    'blob:https://x/1',
    'data:text/plain,hi',
    'file:///tmp/a',
    'ftp://x/a',
    'https://limewire.com/decrypt/download?downloadId=9b346972-dc44-4792-9e06-9eac717b1b48',
  ]) {
    assert.equal(await V.captureDownload({ id: 3, url }), false, url);
  }
  assert.equal(
    await V.captureDownload({ id: 4, url: 'https://example.com/redir', finalUrl: 'https://limewire.com/decrypt/download?downloadId=1' }),
    false
  );
  assert.equal(calls.pause.length, 0);
  assert.equal(calls.native.length, 0);
});

test('keeps Google contribution downloads in the browser after a redirect', async () => {
  const { V, calls } = load();
  const finalUrl = 'https://contribution.usercontent.google.com/download';
  assert.equal(await V.captureDownload({
    id: 40,
    url: 'https://example.com/archive',
    finalUrl,
    filename: 'archive.zip',
    mime: 'application/zip',
  }), false);
  assert.equal(calls.pause.length, 0);
  assert.equal(calls.native.length, 0);
  assert.equal(calls.cancel.length, 0);
});

test('does nothing while capture is switched off', async () => {
  const { V, calls } = load({ storage: { enabled: false } });
  assert.equal(await V.captureDownload({ id: 4, url: 'https://example.com/a.zip' }), false);
  assert.equal(calls.native.length, 0);
});

test('leaves incognito downloads in the browser', async () => {
  const { V, calls } = load();
  assert.equal(await V.captureDownload({ id: 10, url: 'https://example.com/private.zip', incognito: true }), false);
  assert.equal(calls.native.length, 0);
  assert.equal(calls.pause.length, 0);
});

test('skips files below the minimum size, but not unknown sizes', async () => {
  const { V, calls } = load({ storage: { minSizeMB: 10 } });
  assert.equal(await V.captureDownload({ id: 5, url: 'https://example.com/small.zip', fileSize: 2 * 1048576 }), false);
  assert.equal(calls.native.length, 0);
  assert.equal(await V.captureDownload({ id: 6, url: 'https://example.com/unknown.zip', fileSize: -1 }, { eraseDelayMs: 0 }), true);
  assert.equal(await V.captureDownload({ id: 8, url: 'https://example.com/big.zip', fileSize: 50 * 1048576 }, { eraseDelayMs: 0 }), true);
});

test('right-click "Download with SDM" sends the link with the page as referer', async () => {
  const { V, calls } = load();
  assert.equal(await V.captureLink('https://example.com/f.bin', 'https://example.com/downloads'), true);
  assert.equal(calls.native[0].msg.headers.Referer, 'https://example.com/downloads');
  assert.deepEqual(calls.cancel, []);
  assert.equal(await V.captureLink('javascript:alert(1)', ''), false);
  assert.equal(await V.captureLink('https://example.com/secret.bin', 'https://example.com/', { incognito: true }), false);
  assert.equal(calls.native.length, 1);
});

test('ping reports the version, or the reason it failed', async () => {
  let env = load();
  assert.deepEqual(await env.V.ping(), { ok: true, version: '0.7.0' });
  env = load({ nativeError: 'host not found' });
  const r = await env.V.ping();
  assert.equal(r.ok, false);
  assert.match(r.error, /host not found/);
});

test('captureDownload prefers finalUrl, defers suggest until cancel/decline, and erases immediately', async () => {
  const { V, calls } = load({ reply: { ok: true } });
  const suggestCalls = [];
  const ok = await V.captureDownload({
    id: 11,
    url: 'https://example.com/redir',
    finalUrl: 'https://cdn.example.com/app.zip',
    referrer: 'https://example.com/',
  }, {
    prePaused: true,
    suggest: () => { calls.events.push('suggest'); suggestCalls.push(true); },
  });
  assert.equal(ok, true);
  assert.equal(calls.native[0].msg.url, 'https://cdn.example.com/app.zip');
  assert.deepEqual(calls.pause, []);
  assert.deepEqual(calls.cancel, [11]);
  assert.deepEqual(calls.erase, [{ id: 11 }]);
  assert.deepEqual(suggestCalls, [true]);
  assert.deepEqual(calls.events, ['native', 'cancel', 'suggest', 'erase']);

  const env2 = load({ reply: { ok: false, error: 'Rejected' } });
  const ok2 = await env2.V.captureDownload({ id: 12, url: 'https://example.com/fail.zip' }, {
    prePaused: true,
    suggest: () => env2.calls.events.push('suggest'),
  });
  assert.equal(ok2, false);
  assert.deepEqual(env2.calls.resume, [12]);
  assert.deepEqual(env2.calls.cancel, []);
  assert.deepEqual(env2.calls.events, ['native', 'resume', 'suggest']);
});

test('connectNative reuses a persistent port, auto-disconnects on idle, and reconnects cleanly', async () => {
  const { V, calls, chrome } = load();
  const ports = [];
  chrome.runtime.connectNative = (host) => {
    const msgListeners = [];
    const discListeners = [];
    const p = {
      host,
      posted: [],
      disconnected: false,
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      postMessage(m) {
        if (p.disconnected) throw new Error('disconnected');
        calls.native.push({ host, msg: m });
        p.posted.push(m);
        setImmediate(() => msgListeners.forEach((fn) => fn({ ok: true, version: '1.0.7' })));
      },
      disconnect() { p.disconnected = true; },
      simulateCrash(msg) {
        p.disconnected = true;
        chrome.runtime.lastError = { message: msg };
        discListeners.forEach((fn) => fn());
        chrome.runtime.lastError = null;
      },
    };
    ports.push(p);
    return p;
  };
  V.setIdleDisconnectMs(30);
  assert.equal((await V.ping()).ok, true);
  assert.equal((await V.ping()).ok, true);
  assert.equal(ports.length, 1, 'second message reuses open native port');
  assert.equal(ports[0].posted.length, 2);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ports[0].disconnected, true, 'idle timer disconnects port');

  assert.equal((await V.ping()).ok, true);
  assert.equal(ports.length, 2, 'reconnects transparently after idle disconnect');
  V.disconnectNative();
});

test('does not disable Chrome download UI so non-SDM downloads still show completion popup', async () => {
  const { V, chrome } = load();
  const uiCalls = [];
  chrome.downloads.setUiOptions = (opts, cb) => {
    uiCalls.push(opts);
    cb && cb();
  };
  chrome.downloads.setShelfEnabled = (enabled) => {
    uiCalls.push({ enabled });
  };
  await V.getSettings();
  await V.setSettings({ enabled: true });
  assert.deepEqual(uiCalls, []);
});

test('skips images, web pages, Save As assets, and Chrome PDF viewer downloads', async () => {
  const { V, calls } = load();
  const skipped = [
    { id: 20, url: 'https://example.com/get?id=1', mime: 'image/jpeg', filename: '/tmp/photo.jpg' },
    { id: 21, url: 'https://example.com/avatar', mime: 'image/webp' },
    { id: 22, url: 'https://example.com/img?raw=1', mime: 'application/octet-stream', filename: 'pic.png' },
    { id: 23, url: 'https://example.com/photo.avif' },
    { id: 24, url: 'https://example.com/article', mime: 'text/html; charset=utf-8', filename: 'article.html' },
    { id: 25, url: 'https://example.com/saved.mhtml', mime: 'multipart/related' },
    { id: 26, url: 'https://example.com/doc.pdf', byExtensionId: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
    { id: 27, url: 'https://example.com/export.json', byExtensionId: 'other-extension-id' },
  ];
  for (const item of skipped) {
    assert.equal(await V.captureDownload(item), false, JSON.stringify(item));
  }
  assert.equal(calls.pause.length, 0);
  assert.equal(calls.native.length, 0);

  // Disk .img and archives from .html downloaders (with real zip filename/mime) still capture.
  assert.equal(await V.captureDownload({ id: 28, url: 'https://example.com/ubuntu.img', mime: 'application/octet-stream' }, { eraseDelayMs: 0 }), true);
  assert.equal(await V.captureDownload({ id: 29, url: 'https://example.com/download.html?id=1', mime: 'application/zip', filename: 'bundle.zip' }, { eraseDelayMs: 0 }), true);
});

test('isDirectDownloadLink and captureClick intercept direct downloads and skip viewer/inline/image URLs', async () => {
  const { V, calls, store } = load({ cookies: [{ name: 'c', value: '1' }], reply: { ok: true } });
  assert.equal(V.isDirectDownloadLink('https://example.com/app.zip?dl=1', false), true);
  assert.equal(V.isDirectDownloadLink('https://example.com/setup.exe', false), true);
  assert.equal(V.isDirectDownloadLink('https://example.com/ubuntu.img', false), true);
  assert.equal(V.isDirectDownloadLink('https://github.com/org/repo/blob/main/foo.zip', false), false);
  assert.equal(V.isDirectDownloadLink('https://example.com/export', true), true);
  assert.equal(V.isDirectDownloadLink('https://example.com/export', true, 'report.csv'), true);
  assert.equal(V.isDirectDownloadLink('https://example.com/photo.png', true), false);
  assert.equal(V.isDirectDownloadLink('https://example.com/avatar', true, 'avatar.webp'), false);
  assert.equal(V.isDirectDownloadLink('https://example.com/page.html', true), false);
  assert.equal(V.isDirectDownloadLink('https://example.com/doc.pdf', false), false);
  assert.equal(V.isDirectDownloadLink('https://example.com/video.mp4', false), false);
  assert.equal(V.isDirectDownloadLink('https://limewire.com/decrypt/download?id=1', true), false);
  assert.equal(V.isDirectDownloadLink('blob:https://example.com/123', true), false);

  const ok = await V.captureClick('https://example.com/file.zip', 'https://example.com/index.html', { filename: 'custom.zip' });
  assert.equal(ok, true);
  assert.equal(calls.native[0].msg.type, 'add');
  assert.equal(calls.native[0].msg.intercept, true);
  assert.equal(calls.native[0].msg.verified, undefined);
  assert.equal(calls.native[0].msg.filename, 'custom.zip');
  assert.equal(calls.native[0].msg.headers.Cookie, 'c=1');
  assert.equal(store.lastStatus.ok, true);
});

test('background listeners skip Save Image As and defer suggest until SDM answers', async () => {
  const { chrome, calls } = load({ reply: { ok: true } });
  const listeners = { created: [], determining: [], message: [], installed: [], startup: [], menuClicked: [] };
  chrome.runtime.onMessage = { addListener: (fn) => listeners.message.push(fn) };
  chrome.runtime.onInstalled = { addListener: (fn) => listeners.installed.push(fn) };
  chrome.runtime.onStartup = { addListener: (fn) => listeners.startup.push(fn) };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) } };
  chrome.downloads.onCreated = { addListener: (fn) => listeners.created.push(fn) };
  chrome.downloads.onDeterminingFilename = { addListener: (fn) => listeners.determining.push(fn) };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));
  const addCalls = () => calls.native.filter((c) => c.msg.type === 'add');

  // 1) Mark an extensionless image URL via contextmenu ("Save image as...")
  listeners.message[0]({ type: 'sdm-mark-save-as', urls: ['https://cdn.example.com/media/12345'] }, {}, () => {});
  let suggested = false;
  const ret1 = listeners.determining[0]({
    id: 50,
    url: 'https://cdn.example.com/media/12345',
    mime: 'application/octet-stream',
    state: 'in_progress',
  }, () => { suggested = true; });
  assert.equal(ret1, undefined);
  assert.equal(suggested, true);
  assert.equal(addCalls().length, 0);

  // 2) Normal small download waits for SDM before suggest(), then cancels & erases
  let smallSuggested = false;
  const ret2 = listeners.determining[0]({
    id: 51,
    url: 'https://example.com/download?id=9',
    mime: 'application/zip',
    filename: 'small.zip',
    state: 'in_progress',
  }, () => { smallSuggested = true; });
  assert.equal(ret2, true);
  assert.equal(smallSuggested, false, 'must defer suggest until SDM accepts');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(smallSuggested, true);
  assert.equal(addCalls().length, 1);
  assert.deepEqual(calls.cancel, [51]);
  assert.deepEqual(calls.erase, [{ id: 51 }]);

  // 3) onCreated skips forced-path saves (e.g. Save Page As with filename already set)
  listeners.created[0]({
    id: 52,
    url: 'https://example.com/page.html',
    filename: '/home/u/Downloads/page.html',
    state: 'in_progress',
  });
  assert.equal(calls.pause.length, 1); // only id 51 from test 2
  assert.equal(addCalls().length, 1);

  // 4) Pre-paused download whose MIME turns out to be image/png is resumed and suggested
  listeners.created[0]({
    id: 53,
    url: 'https://example.com/get-asset?id=7',
    mime: 'application/octet-stream',
    state: 'in_progress',
  });
  let imgSuggested = false;
  const ret4 = listeners.determining[0]({
    id: 53,
    url: 'https://example.com/get-asset?id=7',
    mime: 'image/png',
    filename: 'avatar.png',
    state: 'in_progress',
  }, () => { imgSuggested = true; });
  assert.equal(ret4, undefined);
  assert.equal(imgSuggested, true);
  assert.deepEqual(calls.resume, [53]);
  assert.equal(addCalls().length, 1);
});

test('syncExtractors and isSupportedVideoPage detect yt-dlp sites in O(1) and wire 1-click action', async () => {
  const { V, calls, chrome } = load({
    cookies: [{ name: 'sid', value: 'secret' }],
    reply: {
      ok: true,
      stamp: 'v-new',
      domains: ['youtube.com', '24tv.ua'],
      names: ['pornhub', 'xvideos', 'futurenewsite'],
    },
  });
  const actionState = { popups: [], titles: [], clicked: [] };
  const listeners = { created: [], determining: [], message: [], installed: [], startup: [], menuClicked: [] };
  chrome.runtime.onMessage = { addListener: (fn) => listeners.message.push(fn) };
  chrome.runtime.onInstalled = { addListener: (fn) => listeners.installed.push(fn) };
  chrome.runtime.onStartup = { addListener: (fn) => listeners.startup.push(fn) };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) } };
  chrome.downloads.onCreated = { addListener: (fn) => listeners.created.push(fn) };
  chrome.downloads.onDeterminingFilename = { addListener: (fn) => listeners.determining.push(fn) };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  assert.equal(await V.syncExtractors(), true);
  assert.equal(V.isSupportedVideoPage('https://www.pornhub.com/view_video.php?viewkey=6ad755e88a4c8'), true);
  assert.equal(V.isSupportedVideoPage('https://www.youtube.com/watch?v=NiVVvkUCWZo'), true);
  assert.equal(V.isSupportedVideoPage('https://www.youtube.com/'), false);
  assert.equal(V.isSupportedVideoPage('https://www.futurenewsite.io/watch/99'), true);
  assert.equal(V.isSupportedVideoPage('https://24tv.ua/news/1'), true);
  assert.equal(V.isSupportedVideoPage('https://www.pornhub.com/'), false);
  assert.equal(V.isSupportedVideoPage('https://www.dropbox.com/s/123/file'), false);
  assert.equal(V.isSupportedVideoPage('https://example.com/movie.mp4'), false);

  assert.equal(await V.openInSdm('https://www.pornhub.com/view_video.php?viewkey=1', { incognito: false }), true);
  assert.equal(calls.native.at(-1).msg.open_dialog, true);
  assert.equal(calls.native.at(-1).msg.headers.Cookie, 'sid=secret');

  assert.equal(await V.openInSdm('https://www.pornhub.com/view_video.php?viewkey=2', { incognito: true }), true);
  assert.equal(calls.native.at(-1).msg.open_dialog, true);
  assert.equal(calls.native.at(-1).msg.headers.Cookie, undefined);

  const tabListeners = { updated: [], activated: [] };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: (fn) => tabListeners.updated.push(fn) },
    onActivated: { addListener: (fn) => tabListeners.activated.push(fn) },
    get: (id, cb) => cb({ id, url: 'https://www.youtube.com/watch?v=NiVVvkUCWZo' }),
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setTimeout(r, 30));

  listeners.message[0]({ type: 'sdm-tab-url', url: 'https://www.pornhub.com/view_video.php?viewkey=abc' }, { tab: { id: 10 } }, () => {});
  assert.deepEqual(actionState.popups.at(-1), { tabId: 10, popup: '' });
  assert.deepEqual(actionState.titles.at(-1), { tabId: 10, title: 'Open in SDM' });

  // Reloading / navigating a second supported URL on the same tab must re-apply setPopup (never skip due to stale cache).
  const countBefore = actionState.popups.length;
  listeners.message[0]({ type: 'sdm-tab-url', url: 'https://www.youtube.com/watch?v=NiVVvkUCWZo' }, { tab: { id: 10 } }, () => {});
  assert.equal(actionState.popups.length, countBefore + 1);
  assert.deepEqual(actionState.popups.at(-1), { tabId: 10, popup: '' });

  // tabs.onUpdated and tabs.onActivated also re-apply per-tab popup after Chrome resets it.
  tabListeners.updated[0](10, { status: 'complete' }, { id: 10, url: 'https://www.youtube.com/watch?v=NiVVvkUCWZo' });
  assert.equal(actionState.popups.length, countBefore + 2);
  assert.deepEqual(actionState.popups.at(-1), { tabId: 10, popup: '' });

  tabListeners.activated[0]({ tabId: 10 });
  assert.equal(actionState.popups.length, countBefore + 3);
  assert.deepEqual(actionState.popups.at(-1), { tabId: 10, popup: '' });

  listeners.message[0]({ type: 'sdm-tab-url', url: 'https://github.com/rust-lang/rust' }, { tab: { id: 10 } }, () => {});
  assert.deepEqual(actionState.popups.at(-1), { tabId: 10, popup: 'popup.html' });
  assert.deepEqual(actionState.titles.at(-1), { tabId: 10, title: 'SDM' });

  actionState.clicked[0]({ id: 10, url: 'https://www.pornhub.com/view_video.php?viewkey=abc', incognito: false });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.native.at(-1).msg.type, 'add');
  assert.equal(calls.native.at(-1).msg.open_dialog, true);
  assert.equal(calls.native.at(-1).msg.url, 'https://www.pornhub.com/view_video.php?viewkey=abc');
});

test('ping returns and caches the app theme preference', async () => {
  const { V, store } = load({ reply: { ok: true, version: '0.7.0', theme: 1 } });
  const r = await V.ping();
  assert.deepEqual(r, { ok: true, version: '0.7.0', theme: 1 });
  assert.equal(store.theme, 1);

  const dark = load({ reply: { ok: true, version: '0.7.0', theme: 2 } });
  assert.deepEqual(await dark.V.ping(), { ok: true, version: '0.7.0', theme: 2 });
  assert.equal(dark.store.theme, 2);

  const invalid = load({ reply: { ok: true, version: '0.7.0', theme: 99 } });
  assert.deepEqual(await invalid.V.ping(), { ok: true, version: '0.7.0' });
  assert.equal(invalid.store.theme, undefined);
});

test('isGenericMediaLabel filters synthetic codec/stream names like media-video-hvc1', () => {
  const { V } = load();
  for (const name of [
    '',
    'master.m3u8',
    'master.m3u8 (cdn.example.com)',
    'index.m3u8',
    'playlist.mpd',
    'chunklist_b1200000.m3u8',
    'prog_index.m3u8',
    'videoplayback',
    'media-video-hvc1',
    'media-video-hvc1.mp4',
    'media-video-avc1',
    'media-video-vp09.webm',
    'media-audio-mp4a.m4a',
    'video-hvc1.mp4',
    'audio-mp4a.m4a',
    '0123456789abcdef0123',
    'o0UEkCIWIp0RwRhFDidDfGGGweAFQneABIbsEe',
    'TmMsfymeDxS_R8ZHGhoXZFLkMg1yk7zzQaRRibJzE4uboysbMjmVwBadmhuCNmXIMcdCo47NAp5srRYpb',
  ]) {
    assert.equal(V.isGenericMediaLabel(name), true, `expected generic: ${name}`);
  }
  for (const name of [
    'my-vacation-video.mp4',
    'Cool TikTok Edit',
    'media-interview-2026.mp4',
    'video-tutorial-rust.mp4',
    'RustTutorial2026',
  ]) {
    assert.equal(V.isGenericMediaLabel(name), false, `expected real title: ${name}`);
  }
});

test('isSupportedVideoPage matches Facebook share/video and Instagram stories', () => {
  const { V } = load();
  assert.equal(V.isSupportedVideoPage('https://www.facebook.com/share/v/abc123/'), true);
  assert.equal(V.isSupportedVideoPage('https://www.facebook.com/share/r/xyz789/'), true);
  assert.equal(V.isSupportedVideoPage('https://www.facebook.com/video/123456'), true);
  assert.equal(V.isSupportedVideoPage('https://www.instagram.com/stories/user/123/'), true);
  assert.equal(V.isSupportedVideoPage('https://www.facebook.com/'), false);
});

test('detected webpage media enables 1-click SDM dialog and forwards page title', async () => {
  const { V, calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const webListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, msg, cb) => {
      if (msg.type === 'sdm-get-page-video') {
        cb({ url: '', title: 'My Real Video Title' });
      }
    },
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  webListeners[0]({
    tabId: 42,
    statusCode: 200,
    type: 'media',
    url: 'https://v16.tiktokcdn.com/obj/media-video-hvc1.mp4',
    initiator: 'https://www.tiktok.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '5000000' },
    ],
  });

  assert.deepEqual(actionState.popups.at(-1), { tabId: 42, popup: '' });
  assert.deepEqual(actionState.titles.at(-1), { tabId: 42, title: 'Open in SDM' });

  actionState.clicked[0]({ id: 42, url: 'https://www.tiktok.com/', title: 'TikTok - Make Your Day', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.type, 'add');
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://v16.tiktokcdn.com/obj/media-video-hvc1.mp4');
  assert.equal(last.headers['X-SDM-Page-Title'], 'My Real Video Title');
  assert.equal(last.headers.Referer, 'https://www.tiktok.com');
  assert.equal(V.isGenericMediaLabel('media-video-hvc1.mp4'), true);
});

test('cleanPageTitle strips unread badges and rejects bare site names', () => {
  const { V } = load();
  assert.equal(V.cleanPageTitle('(20+) Facebook'), '');
  assert.equal(V.cleanPageTitle('Facebook'), '');
  assert.equal(V.cleanPageTitle('TikTok - Make Your Day'), '');
  assert.equal(V.cleanPageTitle('TikTok'), '');
  assert.equal(V.cleanPageTitle('(3) Amazing Reel | Facebook'), 'Amazing Reel');
  assert.equal(V.cleanPageTitle('Funny Cat Video - TikTok'), 'Funny Cat Video');
  assert.equal(V.cleanPageTitle('Dhruv Rathee explaining AI'), 'Dhruv Rathee explaining AI');
  assert.equal(V.cleanPageTitle('Vrushakarma — HDPlay4u', 'https://hdplay4u.net/watch/tt28666886'), 'Vrushakarma');
  assert.equal(V.cleanPageTitle('Some Movie | MyStreamSite', 'https://mystreamsite.io/watch/1'), 'Some Movie');
});

test('sdm-record-stream detects disguised HLS/DASH manifests and prefers master playlists', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const msgListeners = [];
  chrome.runtime.onMessage = { addListener: (fn) => msgListeners.push(fn) };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'Vrushakarma — HDPlay4u' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  // Sub-playlist arrives first, then master playlist disguised as .txt
  msgListeners[0]({
    type: 'sdm-record-stream',
    url: 'https://cdn.example.net/stream/720p.txt',
    kind: 'HLS',
    isMaster: false,
    initiator: 'https://hdplay4u.net/watch/tt28666886',
  }, { tab: { id: 77 } }, () => {});

  msgListeners[0]({
    type: 'sdm-record-stream',
    url: 'https://cdn.example.net/stream/master.txt',
    kind: 'HLS',
    isMaster: true,
    initiator: 'https://hdplay4u.net/watch/tt28666886',
  }, { tab: { id: 77 } }, () => {});

  assert.deepEqual(actionState.popups.at(-1), { tabId: 77, popup: '' });
  actionState.clicked[0]({ id: 77, url: 'https://hdplay4u.net/watch/tt28666886', title: 'Vrushakarma — HDPlay4u', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://cdn.example.net/stream/master.txt');
  assert.equal(last.headers['X-SDM-Page-Title'], 'Vrushakarma');
});

test('Facebook Story prefers video stream over audio-only track', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const webListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'Friend Story' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  webListeners[0]({
    tabId: 88,
    statusCode: 200,
    type: 'media',
    url: 'https://video.fbcdn.net/v/audio-only.m4a',
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'audio/mp4' },
      { name: 'Content-Length', value: '9000000' },
    ],
  });
  webListeners[0]({
    tabId: 88,
    statusCode: 200,
    type: 'media',
    url: 'https://video.fbcdn.net/v/story-video.mp4',
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '2000000' },
    ],
  });

  actionState.clicked[0]({ id: 88, url: 'https://www.facebook.com/stories/12345/67890/', title: '(20+) Facebook', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://video.fbcdn.net/v/story-video.mp4');
  assert.equal(last.headers['X-SDM-Page-Title'], 'Friend Story');
});

test('Facebook Story strips bytestart/byteend and filters efg audio tracks', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const webListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'My FB Story' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  const audioEfg = Buffer.from('{"vencode_tag":"dash_ln_heaac_vbr3_audio","video_id":1209064668312085}').toString('base64');
  const videoEfg = Buffer.from('{"vencode_tag":"dash_r2eve_h264_720p","video_id":1209064668312085}').toString('base64');

  // Small DASH range chunks (< 150 KB) with bytestart/byteend
  webListeners[0]({
    tabId: 89,
    statusCode: 206,
    type: 'xmlhttprequest',
    url: `https://video-sin6-1.xx.fbcdn.net/v/t42/audio.mp4?efg=${encodeURIComponent(audioEfg)}&bytestart=0&byteend=90000`,
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '90001' },
    ],
  });
  webListeners[0]({
    tabId: 89,
    statusCode: 206,
    type: 'xmlhttprequest',
    url: `https://video-sin6-1.xx.fbcdn.net/v/t42/video.mp4?efg=${encodeURIComponent(videoEfg)}&bytestart=0&byteend=65535`,
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '65536' },
    ],
  });

  actionState.clicked[0]({ id: 89, url: 'https://www.facebook.com/stories/123/456/', title: '(20+) Facebook', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, `https://video-sin6-1.xx.fbcdn.net/v/t42/video.mp4?efg=${encodeURIComponent(videoEfg)}`);
  assert.equal(last.headers['X-SDM-Page-Title'], 'My FB Story');
});

test('getBestMedia picks earlier tiny master HLS playlist over larger later level sub-playlist', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const webListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'Avengers: Doomsday' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  webListeners[0]({
    tabId: 91,
    statusCode: 200,
    type: 'xmlhttprequest',
    url: 'https://zephyrin.fyi/range/master-token.m3u8',
    initiator: 'https://hdplay4u.net',
    responseHeaders: [
      { name: 'Content-Type', value: 'application/vnd.apple.mpegurl' },
      { name: 'Content-Length', value: '1800' },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  webListeners[0]({
    tabId: 91,
    statusCode: 200,
    type: 'xmlhttprequest',
    url: 'https://zephyrin.fyi/range/level-1080p-token.m3u8',
    initiator: 'https://hdplay4u.net',
    responseHeaders: [
      { name: 'Content-Type', value: 'application/vnd.apple.mpegurl' },
      { name: 'Content-Length', value: '240000' },
    ],
  });

  actionState.clicked[0]({ id: 91, url: 'https://hdplay4u.net/watch/tt21357150', title: 'Avengers: Doomsday — HDPlay4u', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://zephyrin.fyi/range/master-token.m3u8');
});

test('sendNative retries once transparently when a reused port disconnects asynchronously', async () => {
  const { V, chrome } = load();
  const ports = [];
  chrome.runtime.connectNative = (host) => {
    const msgListeners = [];
    const discListeners = [];
    const idx = ports.length;
    let firstPost = true;
    const p = {
      host,
      posted: [],
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      postMessage(m) {
        p.posted.push(m);
        if (idx === 0 && !firstPost) {
          // Simulate stale reused port dying asynchronously after postMessage.
          setImmediate(() => {
            chrome.runtime.lastError = { message: 'Native host has exited.' };
            discListeners.forEach((fn) => fn());
            chrome.runtime.lastError = null;
          });
          return;
        }
        firstPost = false;
        setImmediate(() => msgListeners.forEach((fn) => fn({ ok: true, version: '3.1.0' })));
      },
      disconnect() {},
    };
    ports.push(p);
    return p;
  };

  assert.equal((await V.ping()).ok, true);
  assert.equal(ports.length, 1);

  // Second call reuses port 0 which dies asynchronously -> must auto-retry on port 1 and succeed on 1st click!
  assert.equal((await V.openInSdm('https://www.youtube.com/watch?v=abc12345678')).valueOf(), true);
  assert.equal(ports.length, 2);
  assert.equal(ports[1].posted.length, 1);
  V.disconnectNative();
});

test('Facebook Story prefers progressive HD MP4 from GraphQL over partial DASH range chunk', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  const webListeners = [];
  const msgListeners = [];
  chrome.runtime.onMessage = { addListener: (fn) => msgListeners.push(fn) };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'Friend Story' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  webListeners[0]({
    tabId: 95,
    statusCode: 206,
    type: 'xmlhttprequest',
    url: 'https://video-sin6-1.xx.fbcdn.net/v/t42/dash-only.mp4?bytestart=0&byteend=300000',
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '300001' },
    ],
  });
  msgListeners[0]({
    type: 'sdm-record-stream',
    url: 'https://video-sin6-1.xx.fbcdn.net/v/t42/story-hd-progressive.mp4',
    kind: 'MP4',
    isMaster: false,
    isProgressive: true,
    isHd: true,
    initiator: 'https://www.facebook.com/stories/111/222/',
  }, { tab: { id: 95 } }, () => {});

  actionState.clicked[0]({ id: 95, url: 'https://www.facebook.com/stories/111/222/', title: '(20+) Facebook', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://video-sin6-1.xx.fbcdn.net/v/t42/story-hd-progressive.mp4');
});

test('syncExtractors deduplicates concurrent calls and captureLink forwards cleaned pageTitle', async () => {
  const { V, calls } = load({
    reply: { ok: true, stamp: 's1', domains: ['vimeo.com'], names: ['customvid'] },
  });
  const [a, b, c] = await Promise.all([V.syncExtractors(), V.syncExtractors(), V.syncExtractors()]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(c, true);
  assert.equal(calls.native.filter((x) => x.msg.type === 'extractors').length, 1);
  assert.equal(V.isExtractorsStale(), false);

  assert.equal(
    await V.captureLink('https://cdn.example.com/v.m3u8', 'https://example.com/watch/1', {
      openDialog: true,
      pageTitle: '(3) Great Video - YouTube',
    }),
    true
  );
  const addMsg = calls.native.at(-1).msg;
  assert.equal(addMsg.open_dialog, true);
  assert.equal(addMsg.headers['X-SDM-Page-Title'], 'Great Video');
});

test('service worker wake does not spam extractors ahead of a click or clobber 1-click popup on empty tabUrls', async () => {
  const { calls, chrome } = load({
    storage: {
      extractors: {
        stamp: 'cached-1',
        syncedAt: Date.now() - 10 * 60 * 60 * 1000, // stale (>6h)
        domains: [],
        names: ['cachedvideosite'],
      },
    },
    reply: { ok: true },
  });
  const actionState = { popups: [], titles: [], clicked: [] };
  const removedListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.tabs = {
    onRemoved: { addListener: (fn) => removedListeners.push(fn) },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    query: (_q, cb) => cb([{ id: 7, url: 'https://www.cachedvideosite.com/watch/123' }]),
    get: (id, cb) => cb({ id, url: 'https://www.cachedvideosite.com/watch/123' }),
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', title: 'Cached Video' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setTimeout(r, 20));

  // No immediate native `extractors` message fired on wake (deferred so clicks go first).
  assert.equal(calls.native.filter((x) => x.msg.type === 'extractors').length, 0);
  // Cached dynamic extractor from storage.local immediately enabled 1-click popup: ''.
  assert.deepEqual(actionState.popups.at(-1), { tabId: 7, popup: '' });

  // Clicking on the cached dynamic extractor site immediately sends open_dialog: true.
  actionState.clicked[0]({ id: 7, url: 'https://www.cachedvideosite.com/watch/123', title: 'Cached Video', incognito: false });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.native.length, 1);
  assert.equal(calls.native[0].msg.type, 'add');
  assert.equal(calls.native[0].msg.open_dialog, true);
});

test('embedded video tab does not downgrade to popup.html while sessionMediaReady is loading', async () => {
  const { chrome } = load({ reply: { ok: true } });
  const actionState = { popups: [], titles: [], clicked: [] };
  let finishSessionGet = null;
  chrome.storage.session = {
    get(_keys, cb) {
      finishSessionGet = () => cb({
        sdm_media_55: [{
          url: 'https://elysianora.top/range/stream-token',
          kind: 'HLS',
          isStream: true,
          isMaster: true,
          initiator: 'https://hdplay4u.net/watch/tt123',
          at: Date.now(),
        }],
      });
    },
    set(_obj, cb) { cb && cb(); },
    remove(_k, cb) { cb && cb(); },
  };
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    query: (_q, cb) => cb([{ id: 55, url: 'https://hdplay4u.net/watch/tt123' }]),
    get: (id, cb) => cb({ id, url: 'https://hdplay4u.net/watch/tt123' }),
  };
  chrome.action = {
    setPopup: (o) => actionState.popups.push(o),
    setTitle: (o) => actionState.titles.push(o),
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setTimeout(r, 15));

  // Must NOT have downgraded tab 55 to popup.html before session storage finished restoring.
  assert.equal(actionState.popups.some((p) => p.tabId === 55 && p.popup === 'popup.html'), false);

  finishSessionGet();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(actionState.popups.at(-1), { tabId: 55, popup: '' });
});

test('Facebook feed/stories badge shows 1 instead of 25 preloaded DASH/audio streams', async () => {
  const { chrome } = load({ reply: { ok: true } });
  const badges = [];
  const webListeners = [];
  const msgListeners = [];
  chrome.runtime.onMessage = { addListener: (fn) => msgListeners.push(fn) };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
  };
  chrome.action = {
    setPopup: () => {},
    setTitle: () => {},
    setBadgeText: (o) => badges.push(o),
    setBadgeBackgroundColor: () => {},
    setBadgeTextColor: () => {},
    onClicked: { addListener: () => {} },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  msgListeners[0]({ type: 'sdm-tab-url', url: 'https://www.facebook.com/' }, { tab: { id: 60 } }, () => {});
  for (let i = 0; i < 25; i++) {
    webListeners[0]({
      tabId: 60,
      statusCode: 200,
      type: 'xmlhttprequest',
      url: `https://video.fbcdn.net/v/stream_${i}.mp4`,
      initiator: 'https://www.facebook.com',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '2000000' },
      ],
    });
  }
  assert.deepEqual(badges.at(-1), { tabId: 60, text: '1' });

  // Embedded HLS player with 1 master + 3 level sub-playlists also shows 1 instead of 4.
  msgListeners[0]({ type: 'sdm-tab-url', url: 'https://hdplay4u.net/watch/tt999' }, { tab: { id: 61 } }, () => {});
  msgListeners[0]({ type: 'sdm-record-stream', url: 'https://elysianora.top/range/master.txt', kind: 'HLS', isMaster: true }, { tab: { id: 61 } }, () => {});
  msgListeners[0]({ type: 'sdm-record-stream', url: 'https://elysianora.top/range/1080.txt', kind: 'HLS', isMaster: false }, { tab: { id: 61 } }, () => {});
  msgListeners[0]({ type: 'sdm-record-stream', url: 'https://elysianora.top/range/720.txt', kind: 'HLS', isMaster: false }, { tab: { id: 61 } }, () => {});
  assert.deepEqual(badges.at(-1), { tabId: 61, text: '1' });
});

test('Facebook Story pairs matching efg.video_id audio track via X-SDM-Audio-Url header', async () => {
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { clicked: [] };
  const webListeners = [];
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.webRequest = { onHeadersReceived: { addListener: (fn) => webListeners.push(fn) } };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({ url: '', audioUrl: '', title: 'Friend Story' }),
  };
  chrome.action = {
    setPopup: () => {},
    setTitle: () => {},
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  const audioEfg = Buffer.from('{"vencode_tag":"dash_ln_heaac_vbr3_audio","video_id":9988776655443322}').toString('base64');
  const videoEfg = Buffer.from('{"vencode_tag":"dash_r2eve_h264_720p","video_id":9988776655443322}').toString('base64');

  webListeners[0]({
    tabId: 96,
    statusCode: 206,
    type: 'xmlhttprequest',
    url: `https://video.fbcdn.net/v/story-audio.mp4?efg=${encodeURIComponent(audioEfg)}&bytestart=0&byteend=80000`,
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '80001' },
    ],
  });
  webListeners[0]({
    tabId: 96,
    statusCode: 206,
    type: 'xmlhttprequest',
    url: `https://video.fbcdn.net/v/story-video.mp4?efg=${encodeURIComponent(videoEfg)}&bytestart=0&byteend=200000`,
    initiator: 'https://www.facebook.com',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '200001' },
    ],
  });

  actionState.clicked[0]({ id: 96, url: 'https://www.facebook.com/stories/111/222/', title: '(2) Facebook', incognito: false });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, `https://video.fbcdn.net/v/story-video.mp4?efg=${encodeURIComponent(videoEfg)}`);
  assert.equal(
    last.headers['X-SDM-Audio-Url'],
    `https://video.fbcdn.net/v/story-audio.mp4?efg=${encodeURIComponent(audioEfg)}`
  );
  assert.equal(last.headers['X-SDM-Page-Title'], 'Friend Story');
});

test('sniffer.js picks the exact active Facebook Story URL and thumbnail without bleeding from previous story', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const code = fs.readFileSync(path.resolve(__dirname, '../sniffer.js'), 'utf8');

  const listeners = {};
  const dataset = {};
  const trayJson = JSON.stringify({
    buckets: [
      {
        id: '111111111111111',
        __typename: 'Story',
        story: {
          id: 'UzpfSVNDOjEwMDAwMDAwMDAwMDAwMQ==',
          attachments: [{
            media: {
              id: '100000000000001',
              preferred_thumbnail: { image: { uri: 'https://scontent.fktm10-1.fna.fbcdn.net/v/manish_thumb.jpg' } },
              progressive_url: 'https://scontent.fktm10-1.fna.fbcdn.net/o1/v/t2/f2/m367/manish_video.mp4',
              quality: 'HD',
            },
          }],
        },
      },
      {
        id: '577155549409301',
        __typename: 'Story',
        story: {
          id: 'UzpfSVNDOjExODIwODAyODE0NTU1NjY=',
          attachments: [{
            media: {
              id: '1182080281455566',
              preferred_thumbnail: { image: { uri: 'https://scontent.fktm10-1.fna.fbcdn.net/v/sushila_thumb.jpg' } },
              progressive_url: 'https://scontent.fktm10-1.fna.fbcdn.net/o1/v/t2/f2/m367/sushila_video.mp4',
              quality: 'HD',
            },
          }],
        },
      },
    ],
  });

  const sandbox = {
    URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    TextDecoder,
    Uint8Array,
    location: { href: 'https://www.facebook.com/stories/577155549409301/UzpfSVNDOjExODIwODAyODE0NTU1NjY=/', hostname: 'www.facebook.com', pathname: '/stories/577155549409301/UzpfSVNDOjExODIwODAyODE0NTU1NjY=/' },
    document: {
      contentType: 'text/html',
      documentElement: { dataset },
      querySelectorAll: () => [{ textContent: trayJson }],
    },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    postMessage: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  dataset.sdmFbHints = JSON.stringify(['1182080281455566', 'UzpfSVNDOjExODIwODAyODE0NTU1NjY=', '577155549409301']);
  listeners['__sdm_query_fb_story']();

  assert.equal(dataset.sdmFbUrl, 'https://scontent.fktm10-1.fna.fbcdn.net/o1/v/t2/f2/m367/sushila_video.mp4');
  assert.equal(dataset.sdmFbThumbUrl, 'https://scontent.fktm10-1.fna.fbcdn.net/v/sushila_thumb.jpg');
});

test('sniffer.js extracts exact TikTok video originCover thumbnail by video ID', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const code = fs.readFileSync(path.resolve(__dirname, '../sniffer.js'), 'utf8');

  const listeners = {};
  const dataset = {};
  const rehydrationJson = JSON.stringify({
    itemList: [
      {
        id: '7717295829635173645',
        video: {
          cover: 'https://p16-common-sign.tiktokcdn.com/tos-useast5/cover_png.image',
          originCover: 'https://p16-common-sign.tiktokcdn.com/tos-useast5/origin_jpeg.image',
        },
      },
    ],
  });

  const sandbox = {
    URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    TextDecoder,
    Uint8Array,
    location: { href: 'https://www.tiktok.com/@tiktok/video/7717295829635173645', hostname: 'www.tiktok.com', pathname: '/@tiktok/video/7717295829635173645' },
    document: {
      contentType: 'text/html',
      documentElement: { dataset },
      getElementById: (id) => (id === '__UNIVERSAL_DATA_FOR_REHYDRATION__' ? { textContent: rehydrationJson } : null),
      querySelectorAll: () => [],
    },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    postMessage: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  dataset.sdmTtVid = '7717295829635173645';
  listeners['__sdm_query_tt_thumb']();

  assert.equal(dataset.sdmTtThumbUrl, 'https://p16-common-sign.tiktokcdn.com/tos-useast5/origin_jpeg.image');
});

test('sniffer.js and background.js extract exact Instagram Story video, thumbnail, and paired audio without hitting Chrome cookie DB', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const code = fs.readFileSync(path.resolve(__dirname, '../sniffer.js'), 'utf8');

  const listeners = {};
  const dataset = {};
  const igTrayJson = JSON.stringify({
    reels_media: [{
      items: [
        {
          pk: '4060031094357700001',
          image_versions2: { candidates: [{ width: 1080, height: 1920, url: 'https://scontent.cdninstagram.com/v/prev_thumb.jpg' }] },
          video_versions: [{ width: 720, height: 1280, url: 'https://scontent.cdninstagram.com/v/prev_story.mp4' }],
        },
        {
          pk: '4060031094357705383',
          image_versions2: { candidates: [{ width: 1080, height: 1920, url: 'https://scontent.cdninstagram.com/v/parbat_thumb.jpg' }] },
          video_versions: [
            { width: 480, height: 854, url: 'https://scontent.cdninstagram.com/v/parbat_sd.mp4' },
            { width: 1080, height: 1920, url: 'https://scontent.cdninstagram.com/v/parbat_hd.mp4' },
          ],
        },
      ],
    }],
  });

  const sandbox = {
    URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    TextDecoder,
    Uint8Array,
    location: { href: 'https://www.instagram.com/stories/parbatpandey.1/4060031094357705383/', hostname: 'www.instagram.com', pathname: '/stories/parbatpandey.1/4060031094357705383/' },
    document: {
      contentType: 'text/html',
      documentElement: { dataset },
      querySelectorAll: () => [{ textContent: igTrayJson }],
    },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    postMessage: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  dataset.sdmIgStoryId = '4060031094357705383';
  listeners['__sdm_query_ig_story']();
  assert.equal(dataset.sdmIgUrl, 'https://scontent.cdninstagram.com/v/parbat_hd.mp4');
  assert.equal(dataset.sdmIgThumbUrl, 'https://scontent.cdninstagram.com/v/parbat_thumb.jpg');

  // Verify background.js routes Instagram Stories through direct CDN media rather than raw instagram.com/stories/... URL
  const { calls, chrome } = load({ reply: { ok: true } });
  const actionState = { clicked: [] };
  chrome.runtime.onMessage = { addListener: () => {} };
  chrome.runtime.onInstalled = { addListener: () => {} };
  chrome.runtime.onStartup = { addListener: () => {} };
  chrome.contextMenus = { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: { addListener: () => {} } };
  chrome.downloads.onCreated = { addListener: () => {} };
  chrome.downloads.onDeterminingFilename = { addListener: () => {} };
  chrome.tabs = {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    onActivated: { addListener: () => {} },
    sendMessage: (_tabId, _msg, cb) => cb({
      url: dataset.sdmIgUrl,
      audioUrl: '',
      title: 'parbatpandey.1 Story',
      thumbnail: dataset.sdmIgThumbUrl,
    }),
  };
  chrome.action = {
    setPopup: () => {},
    setTitle: () => {},
    onClicked: { addListener: (fn) => actionState.clicked.push(fn) },
  };

  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  await new Promise((r) => setImmediate(r));

  actionState.clicked[0]({
    id: 99,
    url: 'https://www.instagram.com/stories/parbatpandey.1/4060031094357705383/',
    title: 'Stories • Instagram',
    incognito: false,
  });
  await new Promise((r) => setTimeout(r, 30));

  const last = calls.native.at(-1).msg;
  assert.equal(last.open_dialog, true);
  assert.equal(last.url, 'https://scontent.cdninstagram.com/v/parbat_hd.mp4');
  assert.equal(last.headers['X-SDM-Page-Title'], 'parbatpandey.1 Story');
  assert.equal(last.headers['X-SDM-Page-Thumbnail'], 'https://scontent.cdninstagram.com/v/parbat_thumb.jpg');
});

test('sniffer.js reads active Facebook Story <video> React Fiber videoID so previously watched videos are never returned', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const code = fs.readFileSync(path.resolve(__dirname, '../sniffer.js'), 'utf8');

  const listeners = {};
  const dataset = {};
  const oldEfg = Buffer.from(JSON.stringify({ vencode_tag: 'dash_h264_720p', video_id: 1111111111111111 })).toString('base64');
  const curVidEfg = Buffer.from(JSON.stringify({ vencode_tag: 'dash_h264_1080p', video_id: 2222222222222222 })).toString('base64');
  const curAudEfg = Buffer.from(JSON.stringify({ vencode_tag: 'dash_heaac_audio', video_id: 2222222222222222 })).toString('base64');

  const activeVideoEl = {
    paused: false,
    currentTime: 2.5,
    getBoundingClientRect: () => ({ left: 400, right: 800, top: 60, bottom: 760, width: 400, height: 700 }),
    __reactFiber$abc: {
      memoizedProps: {},
      return: {
        memoizedProps: {
          videoID: '2222222222222222',
          preferred_thumbnail: { image: { uri: 'https://scontent.fktm10-1.fna.fbcdn.net/v/cur_story_thumb.jpg' } },
        },
        return: null,
      },
    },
  };

  const sandbox = {
    URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    TextDecoder,
    Uint8Array,
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'https://www.facebook.com/stories/999/UzpfSVNDOjIyMg==/', hostname: 'www.facebook.com', pathname: '/stories/999/UzpfSVNDOjIyMg==/' },
    performance: {
      now: () => 10000,
      getEntriesByType: () => [
        // Current story loaded earlier when tray buffered, THEN user watched another video or vice-versa
        { name: `https://video.fbcdn.net/v/cur_video.mp4?efg=${encodeURIComponent(curVidEfg)}&bytestart=0&byteend=90000`, startTime: 5000 },
        { name: `https://video.fbcdn.net/v/cur_audio.mp4?efg=${encodeURIComponent(curAudEfg)}&bytestart=0&byteend=40000`, startTime: 5010 },
        // Another video loaded AFTERWARDS (e.g. pre-buffered next story or previously watched feed chunk)
        { name: `https://video.fbcdn.net/v/other_video.mp4?efg=${encodeURIComponent(oldEfg)}&bytestart=0&byteend=90000`, startTime: 9000 },
      ],
    },
    document: {
      contentType: 'text/html',
      documentElement: { dataset },
      querySelectorAll: (sel) => (sel === 'video' ? [activeVideoEl] : []),
    },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    postMessage: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  dataset.sdmFbHints = JSON.stringify(['UzpfSVNDOjIyMg==']);
  listeners['__sdm_query_fb_story']();

  assert.equal(dataset.sdmFbUrl, `https://video.fbcdn.net/v/cur_video.mp4?efg=${encodeURIComponent(curVidEfg)}`);
  assert.equal(dataset.sdmFbAudioUrl, `https://video.fbcdn.net/v/cur_audio.mp4?efg=${encodeURIComponent(curAudEfg)}`);
  assert.equal(dataset.sdmFbThumbUrl, 'https://scontent.fktm10-1.fna.fbcdn.net/v/cur_story_thumb.jpg');
});
