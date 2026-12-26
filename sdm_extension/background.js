// Chromium (MV3 service worker) loads common.js through importScripts.
if (typeof importScripts === 'function' && typeof SdmCommon === 'undefined') {
  importScripts('common.js');
}

(function () {
  'use strict';
  const api = chrome;
  const V = SdmCommon;

  // Warm settings + locally cached extractors on wake so tab checks are O(1).
  // Defer any stale native-host extractor refresh slightly so it never contends
  // with an immediate toolbar click that just woke the service worker.
  V.getSettings().catch(() => {});
  let deferredSyncTimer = null;
  function scheduleExtractorSyncIfStale(onChanged) {
    if (!V.isExtractorsStale() || deferredSyncTimer !== null) return;
    deferredSyncTimer = setTimeout(() => {
      deferredSyncTimer = null;
      if (!V.isExtractorsStale()) return;
      V.syncExtractors()
        .then((changed) => {
          if (changed && typeof onChanged === 'function') onChanged();
        })
        .catch(() => {});
    }, 3000);
    if (deferredSyncTimer && typeof deferredSyncTimer.unref === 'function') deferredSyncTimer.unref();
  }
  const extractorsLoaded = V.loadExtractors()
    .then(() => {
      refreshAllTrackedTabs();
      scheduleExtractorSyncIfStale(refreshAllTrackedTabs);
      return true;
    })
    .catch(() => false);

  const actionApi = api.action;
  const tabUrls = new Map();
  const tabMedia = new Map(); // tabId -> Map<normUrl, MediaItem>
  let sessionMediaLoaded = false;
  const MAX_MEDIA_PER_TAB = 25;
  const MIN_DIRECT_MEDIA_BYTES = 150 * 1024;
  const MEDIA_EXT_RE = /\.(m3u8|mpd|mp4|webm|mkv|mov|m4v|flv|m4a|mp3|aac|opus)(\?|#|$)/i;
  const SEGMENT_RE = /(\/(seg|segment|chunk|frag|fragment)[-_]?\d+|\.ts(\?|#|$)|\.m4s(\?|#|$))/i;

  function mediaStorageKey(tabId) {
    return 'sdm_media_' + tabId;
  }

  function persistTabMedia(tabId) {
    if (!api.storage || !api.storage.session) return;
    const map = tabMedia.get(tabId);
    const items = map ? Array.from(map.values()) : [];
    try {
      if (items.length > 0) {
        api.storage.session.set({ [mediaStorageKey(tabId)]: items }, () => void api.runtime.lastError);
      } else {
        api.storage.session.remove(mediaStorageKey(tabId), () => void api.runtime.lastError);
      }
    } catch (_) { /* ignore */ }
  }

  const iconBitmaps = new Map();
  const badgeCache = new Map();
  const DEFAULT_ICON_PATHS = {
    16: 'icons/icon16.png',
    32: 'icons/icon32.png',
    48: 'icons/icon48.png',
  };

  async function loadIconBitmap(size) {
    if (iconBitmaps.has(size)) return iconBitmaps.get(size);
    if (typeof createImageBitmap !== 'function' || typeof fetch !== 'function' || !api.runtime || !api.runtime.getURL) {
      return null;
    }
    try {
      const resp = await fetch(api.runtime.getURL('icons/icon' + size + '.png'));
      const blob = await resp.blob();
      const bmp = await createImageBitmap(blob);
      iconBitmaps.set(size, bmp);
      return bmp;
    } catch (_) {
      return null;
    }
  }

  async function renderBadgedIcon(count) {
    const label = count > 99 ? '99' : String(count);
    if (badgeCache.has(label)) return badgeCache.get(label);
    if (typeof OffscreenCanvas !== 'function') return null;
    const out = {};
    for (const size of [16, 32, 48]) {
      const bmp = await loadIconBitmap(size);
      if (!bmp) return null;
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bmp, 0, 0, size, size);

      const twoDigits = label.length >= 2;
      const r = twoDigits ? size * 0.28 : size * 0.24;
      const cx = size - r - size * 0.01;
      const cy = size - r - size * 0.01;

      // Subtle white halo separates the red circle cleanly without hiding the logo.
      ctx.beginPath();
      ctx.arc(cx, cy, r + Math.max(0.75, size * 0.03), 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#e53935';
      ctx.fill();

      const fontSize = Math.max(7, Math.round(size * (twoDigits ? 0.34 : 0.39)));
      ctx.font = '700 ' + fontSize + 'px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, cx, cy + size * 0.02);

      out[size] = ctx.getImageData(0, 0, size, size);
    }
    if (badgeCache.size > 40) badgeCache.clear();
    badgeCache.set(label, out);
    return out;
  }

  function callAction(method, details) {
    if (!actionApi || typeof actionApi[method] !== 'function') return;
    try {
      const res = actionApi[method](details);
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch (_) { /* ignore */ }
  }

  function isFacebookStoryUrl(url) {
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      return (h === 'facebook.com' || h.endsWith('.facebook.com')) && u.pathname.toLowerCase().startsWith('/stories/');
    } catch (_) {
      return false;
    }
  }

  function isInstagramStoryUrl(url) {
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      return (h === 'instagram.com' || h.endsWith('.instagram.com')) && u.pathname.toLowerCase().startsWith('/stories/');
    } catch (_) {
      return false;
    }
  }

  const SOCIAL_FEED_HOST_RE = /(?:^|\.)(?:facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com|reddit\.com)$/i;

  function isSocialFeedUrl(url) {
    try {
      return SOCIAL_FEED_HOST_RE.test(new URL(url).hostname.toLowerCase());
    } catch (_) {
      return false;
    }
  }

  function badgeCountForTab(targetUrl, map, supported) {
    if (supported || !map || map.size === 0) return 0;
    // Social feeds/stories (Facebook, Instagram, TikTok, etc.) pre-fetch dozens of
    // background DASH/audio chunks and upcoming posts, while clicking SDM opens
    // the single active video on screen — show 1 instead of a misleading 25.
    if (isSocialFeedUrl(targetUrl)) return 1;
    const items = Array.from(map.values());
    const nonAudio = items.filter((it) => !it.isAudio);
    const pool = nonAudio.length > 0 ? nonAudio : items;
    const masters = pool.filter((it) => it.isMaster);
    if (masters.length > 0) return masters.length;
    const streams = pool.filter((it) => it.isStream);
    if (streams.length > 1) {
      // Collapse a master + sub-level playlists from the same CDN host into 1 video.
      const streamHosts = new Set(streams.map((it) => it.host || it.url));
      const directCount = pool.length - streams.length;
      return Math.max(1, streamHosts.size + directCount);
    }
    return pool.length;
  }

  function updateMediaBadge(tabId) {
    if (!actionApi) return;
    const targetUrl = tabUrls.get(tabId) || '';
    const map = tabMedia.get(tabId);
    const hasMedia = Boolean(map && map.size > 0);
    if (!targetUrl && !hasMedia) {
      // Service worker may have just woken up without `tabUrls` populated yet;
      // resolve the real tab URL before overwriting per-tab popup state.
      if (api.tabs && typeof api.tabs.get === 'function') {
        try {
          api.tabs.get(tabId, (tab) => {
            void (api.runtime && api.runtime.lastError);
            if (tab && tab.url && !tabUrls.has(tabId)) {
              tabUrls.set(tabId, tab.url);
              updateMediaBadge(tabId);
            }
          });
        } catch (_) { /* ignore */ }
      }
      return;
    }
    const supported = V.isSupportedVideoPage(targetUrl);
    const count = badgeCountForTab(targetUrl, map, supported);
    const oneClick = supported || isFacebookStoryUrl(targetUrl) || hasMedia;
    if (!oneClick && !sessionMediaLoaded) {
      // Avoid downgrading a 1-click embedded-video tab (e.g. hdplay4u) back to
      // popup.html while session storage is still restoring tabMedia on wake.
      return;
    }
    callAction('setPopup', { tabId, popup: oneClick ? '' : 'popup.html' });
    callAction('setTitle', { tabId, title: oneClick ? 'Open in SDM' : 'SDM' });

    if (typeof actionApi.setIcon === 'function' && typeof OffscreenCanvas === 'function') {
      callAction('setBadgeText', { tabId, text: '' });
      if (count <= 0) {
        callAction('setIcon', { tabId, path: DEFAULT_ICON_PATHS });
        return;
      }
      renderBadgedIcon(count)
        .then((imageData) => {
          if (!imageData) {
            callAction('setBadgeText', { tabId, text: String(Math.min(count, 99)) });
            callAction('setBadgeBackgroundColor', { tabId, color: '#e53935' });
            callAction('setBadgeTextColor', { tabId, color: '#ffffff' });
            return;
          }
          // Re-check tab still has media before applying async icon.
          const latest = tabMedia.get(tabId);
          if (latest && latest.size > 0) {
            try {
              const res = actionApi.setIcon({ tabId, imageData }, () => {
                if (api.runtime && api.runtime.lastError) {
                  callAction('setBadgeText', { tabId, text: String(Math.min(latest.size, 99)) });
                  callAction('setBadgeBackgroundColor', { tabId, color: '#e53935' });
                  callAction('setBadgeTextColor', { tabId, color: '#ffffff' });
                }
              });
              if (res && typeof res.catch === 'function') res.catch(() => {});
            } catch (_) { /* ignore */ }
          }
        })
        .catch(() => {});
      return;
    }

    if (typeof actionApi.setBadgeText !== 'function') return;
    callAction('setBadgeText', { tabId, text: count > 0 ? String(Math.min(count, 99)) : '' });
    if (count > 0) {
      callAction('setBadgeBackgroundColor', { tabId, color: '#e53935' });
      callAction('setBadgeTextColor', { tabId, color: '#ffffff' });
    }
  }

  function headerVal(headers, name) {
    if (!Array.isArray(headers)) return '';
    const lower = name.toLowerCase();
    const h = headers.find((x) => x && String(x.name || '').toLowerCase() === lower);
    return h && h.value ? String(h.value).trim() : '';
  }

  function normalizeMediaUrl(rawUrl) {
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return { url: rawUrl || '', wasRangeChunk: false };
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase();
      if (host.endsWith('.fbcdn.net') || host.endsWith('.cdninstagram.com')) {
        const hasRange = u.searchParams.has('bytestart') || u.searchParams.has('byteend');
        if (hasRange) {
          u.searchParams.delete('bytestart');
          u.searchParams.delete('byteend');
          return { url: u.href, wasRangeChunk: true };
        }
      }
      return { url: rawUrl, wasRangeChunk: false };
    } catch (_) {
      return { url: rawUrl, wasRangeChunk: false };
    }
  }

  function parseFbcdnEfg(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (!host.endsWith('.fbcdn.net') && !host.endsWith('.cdninstagram.com')) {
        return { isAudio: false, videoId: '' };
      }
      const efg = u.searchParams.get('efg');
      if (!efg || typeof atob !== 'function') return { isAudio: false, videoId: '' };
      const b64 = efg.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const decoded = atob(padded);
      let tag = '';
      let videoId = '';
      try {
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed.vencode_tag === 'string') tag = parsed.vencode_tag;
        if (parsed && parsed.video_id != null) videoId = String(parsed.video_id);
      } catch (_) {
        const vm = decoded.match(/"video_id"\s*:\s*"?(\d+)"?/i);
        if (vm && vm[1]) videoId = vm[1];
        tag = decoded.replace(/"video_id"\s*:\s*"?\d+"?/gi, '');
      }
      if (!tag) tag = decoded.replace(/"video_id"\s*:\s*"?\d+"?/gi, '');
      const isAudio = /(?:audio|heaac|aac|opus)/i.test(tag) && !/(?:h264|avc1|vp9|av01|hevc|hvc1|progressive)/i.test(tag);
      return { isAudio, videoId };
    } catch (_) {
      return { isAudio: false, videoId: '' };
    }
  }

  function isFbcdnAudioTrack(url) {
    return parseFbcdnEfg(url).isAudio;
  }

  function findPairedAudioUrl(tabId, videoUrl) {
    const { isAudio, videoId } = parseFbcdnEfg(videoUrl);
    if (isAudio || !videoId) return '';
    const map = tabMedia.get(tabId);
    if (!map) return '';
    let bestAudio = null;
    for (const item of map.values()) {
      if (!item || !item.isAudio || !item.url || item.url === videoUrl) continue;
      if (parseFbcdnEfg(item.url).videoId !== videoId) continue;
      if (!bestAudio || (item.size || 0) > (bestAudio.size || 0)) bestAudio = item;
    }
    return bestAudio ? bestAudio.url : '';
  }

  function classifyMedia(url, contentType, contentLength, wasRangeChunk) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    if (SEGMENT_RE.test(url)) return null;
    const ct = (contentType || '').split(';')[0].trim().toLowerCase();
    const isHls = /\.m3u8(\b|[?#/&])/i.test(url)
      || ct === 'application/vnd.apple.mpegurl'
      || ct === 'application/x-mpegurl'
      || ct === 'audio/mpegurl'
      || ct === 'audio/x-mpegurl'
      || ct === 'application/mpegurl';
    const isDash = /\.mpd(\b|[?#/&])/i.test(url) || ct === 'application/dash+xml';
    if (isHls) return { kind: 'HLS', isStream: true, ext: 'm3u8' };
    if (isDash) return { kind: 'DASH', isStream: true, ext: 'mpd' };

    const isVideoCt = ct.startsWith('video/');
    const isAudioCt = ct.startsWith('audio/');
    const extMatch = url.match(MEDIA_EXT_RE);
    if (!isVideoCt && !isAudioCt && !extMatch) return null;
    if (!wasRangeChunk && contentLength > 0 && contentLength < MIN_DIRECT_MEDIA_BYTES) return null;
    const ext = extMatch ? extMatch[1].toLowerCase() : (isAudioCt ? 'mp3' : 'mp4');
    const isAudio = isAudioCt || isFbcdnAudioTrack(url) || (!isVideoCt && /^(?:m4a|mp3|aac|opus)$/i.test(ext));
    return { kind: ext.toUpperCase(), isStream: false, isAudio, ext };
  }

  function mediaLabel(url, info) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, '');
      const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      if (last && last.length > 2 && last.length <= 80 && !V.isGenericMediaLabel(last)) {
        return last;
      }
      if (info.isStream) return info.kind + ' stream (' + host + ')';
      return host + ' ' + info.kind;
    } catch (_) {
      return info.kind + ' media';
    }
  }

  function recordMedia(tabId, details) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    const rawUrl = details && details.url;
    if (!rawUrl) return;
    const { url, wasRangeChunk } = normalizeMediaUrl(rawUrl);
    if (!url) return;
    const ct = headerVal(details.responseHeaders, 'content-type');
    const clRaw = headerVal(details.responseHeaders, 'content-length');
    const contentLength = clRaw ? parseInt(clRaw, 10) || 0 : 0;
    const info = classifyMedia(url, ct, contentLength, wasRangeChunk);
    if (!info) return;

    let map = tabMedia.get(tabId);
    if (!map) {
      map = new Map();
      tabMedia.set(tabId, map);
    }
    const existing = map.get(url);
    if (existing) {
      if (contentLength > existing.size) existing.size = contentLength;
      return;
    }
    if (map.size >= MAX_MEDIA_PER_TAB) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { /* ignore */ }
    const initiator = (details && typeof details.initiator === 'string' && /^https?:\/\//i.test(details.initiator))
      ? details.initiator
      : '';
    map.set(url, {
      url,
      kind: info.kind,
      isStream: info.isStream,
      isAudio: Boolean(info.isAudio),
      ext: info.ext,
      label: mediaLabel(url, info),
      host,
      initiator,
      size: contentLength,
      at: Date.now(),
    });
    persistTabMedia(tabId);
    updateMediaBadge(tabId);
  }

  // Restore per-tab detected media from session storage when the service worker wakes or reloads.
  const sessionMediaReady = new Promise((resolve) => {
    if (!api.storage || !api.storage.session) {
      sessionMediaLoaded = true;
      resolve();
      return;
    }
    try {
      api.storage.session.get(null, (all) => {
        void (api.runtime && api.runtime.lastError);
        if (all && typeof all === 'object') {
          for (const [k, items] of Object.entries(all)) {
            if (!k.startsWith('sdm_media_') || !Array.isArray(items) || items.length === 0) continue;
            const tabId = parseInt(k.slice('sdm_media_'.length), 10);
            if (!Number.isFinite(tabId) || tabId < 0) continue;
            const map = tabMedia.get(tabId) || new Map();
            for (const it of items) {
              if (it && it.url && !map.has(it.url)) map.set(it.url, it);
            }
            if (map.size > 0) {
              tabMedia.set(tabId, map);
            }
          }
        }
        sessionMediaLoaded = true;
        refreshAllTrackedTabs();
        for (const tabId of tabMedia.keys()) {
          updateMediaBadge(tabId);
        }
        resolve();
      });
    } catch (_) {
      sessionMediaLoaded = true;
      resolve();
    }
  });

  function refreshAllTrackedTabs() {
    for (const [tabId, url] of tabUrls.entries()) {
      if (url) updateMediaBadge(tabId);
    }
    if (api.tabs && typeof api.tabs.query === 'function') {
      try {
        api.tabs.query({ active: true }, (tabs) => {
          void (api.runtime && api.runtime.lastError);
          if (!Array.isArray(tabs)) return;
          for (const tab of tabs) {
            if (tab && typeof tab.id === 'number' && tab.url) applyTabAction(tab.id, tab.url);
          }
        });
      } catch (_) { /* ignore */ }
    }
  }

  function clearTabMedia(tabId) {
    tabMedia.delete(tabId);
    persistTabMedia(tabId);
    updateMediaBadge(tabId);
  }

  if (api.webRequest && api.webRequest.onHeadersReceived) {
    try {
      api.webRequest.onHeadersReceived.addListener(
        (details) => {
          if (!details || details.statusCode < 200 || details.statusCode >= 400) return;
          if (details.tabId < 0) return;
          // Ignore top-level document navigations.
          if (details.type === 'main_frame') return;
          recordMedia(details.tabId, details);
        },
        { urls: ['<all_urls>'] },
        ['responseHeaders'],
      );
    } catch (_) { /* ignore */ }
  }

  function applyTabAction(tabId, url) {
    if (!actionApi || typeof tabId !== 'number' || tabId < 0) return;
    if (url) {
      if (tabUrls.size > 200) tabUrls.clear();
      const prev = tabUrls.get(tabId);
      tabUrls.set(tabId, url);
      if (prev && prev !== url) {
        try {
          const p = new URL(prev);
          const n = new URL(url);
          if (p.origin !== n.origin || p.pathname !== n.pathname || p.search !== n.search) {
            tabMedia.delete(tabId);
            persistTabMedia(tabId);
          }
        } catch (_) {
          tabMedia.delete(tabId);
          persistTabMedia(tabId);
        }
      }
    }
    // Always re-apply without skipping: Chrome resets per-tab popup/title
    // state back to default on every navigation commit.
    updateMediaBadge(tabId);
  }

  if (api.tabs) {
    if (api.tabs.onRemoved) {
      api.tabs.onRemoved.addListener((tabId) => {
        tabUrls.delete(tabId);
        clearTabMedia(tabId);
      });
    }
    if (api.tabs.onUpdated) {
      api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (!changeInfo || (!changeInfo.status && !changeInfo.url)) return;
        const url = changeInfo.url || (tab && tab.url) || tabUrls.get(tabId) || '';
        if (url) applyTabAction(tabId, url);
      });
    }
    if (api.tabs.onActivated) {
      api.tabs.onActivated.addListener((info) => {
        if (!info || typeof info.tabId !== 'number' || typeof api.tabs.get !== 'function') return;
        try {
          api.tabs.get(info.tabId, (tab) => {
            void (api.runtime && api.runtime.lastError);
            if (tab && tab.url) applyTabAction(tab.id, tab.url);
          });
        } catch (_) { /* ignore */ }
      });
    }
    if (typeof api.tabs.query === 'function') {
      try {
        api.tabs.query({ active: true }, (tabs) => {
          void (api.runtime && api.runtime.lastError);
          if (!Array.isArray(tabs)) return;
          for (const tab of tabs) {
            if (tab && typeof tab.id === 'number' && tab.url) applyTabAction(tab.id, tab.url);
          }
        });
      } catch (_) { /* ignore */ }
    }
  }
  function recordDetectedStream(tabId, msg) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    const url = msg && typeof msg.url === 'string' ? msg.url : '';
    if (!url || !V.isCapturableUrl(url) || SEGMENT_RE.test(url)) return;
    const kind = msg.kind === 'DASH' ? 'DASH' : (msg.kind === 'MP4' ? 'MP4' : 'HLS');
    const isStream = kind !== 'MP4';
    const ext = kind === 'DASH' ? 'mpd' : (kind === 'MP4' ? 'mp4' : 'm3u8');
    const isMaster = isStream && Boolean(msg.isMaster);
    const isProgressive = Boolean(msg.isProgressive);
    const isHd = Boolean(msg.isHd);
    const info = { kind, isStream, ext };

    let map = tabMedia.get(tabId);
    if (!map) {
      map = new Map();
      tabMedia.set(tabId, map);
    }
    const existing = map.get(url);
    if (existing) {
      if (isMaster && !existing.isMaster) existing.isMaster = true;
      if (isProgressive && !existing.isProgressive) existing.isProgressive = true;
      if (isHd && !existing.isHd) existing.isHd = true;
      existing.at = Date.now();
      persistTabMedia(tabId);
      return;
    }
    if (map.size >= MAX_MEDIA_PER_TAB) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { /* ignore */ }
    const initiator = (msg && typeof msg.initiator === 'string' && /^https?:\/\//i.test(msg.initiator))
      ? msg.initiator
      : '';
    map.set(url, {
      url,
      kind,
      isStream,
      isMaster,
      isAudio: false,
      isProgressive,
      isHd,
      ext,
      label: mediaLabel(url, info),
      host,
      initiator,
      size: 0,
      at: Date.now(),
    });
    persistTabMedia(tabId);
    updateMediaBadge(tabId);
  }

  function compareMedia(a, b) {
    if (Boolean(a.isMaster) !== Boolean(b.isMaster)) return a.isMaster ? -1 : 1;
    if (a.isStream !== b.isStream) return a.isStream ? -1 : 1;
    if (a.isStream && b.isStream) {
      // Master HLS/DASH manifests are small and loaded FIRST; larger later playlists are single-level sub-playlists.
      const aMasterName = /(?:master|manifest|playlist)\.(?:m3u8|mpd)/i.test(a.url || '');
      const bMasterName = /(?:master|manifest|playlist)\.(?:m3u8|mpd)/i.test(b.url || '');
      if (aMasterName !== bMasterName) return aMasterName ? -1 : 1;
      return (a.at || 0) - (b.at || 0);
    }
    if (Boolean(a.isAudio) !== Boolean(b.isAudio)) return a.isAudio ? 1 : -1;
    if (Boolean(a.isProgressive) !== Boolean(b.isProgressive)) return a.isProgressive ? -1 : 1;
    if (Boolean(a.isHd) !== Boolean(b.isHd)) return a.isHd ? -1 : 1;
    return (b.size || 0) - (a.size || 0) || b.at - a.at;
  }

  function getBestMedia(tabId, preferRecent) {
    const map = tabMedia.get(tabId);
    if (!map || map.size === 0) return null;
    const arr = Array.from(map.values());
    if (preferRecent) {
      arr.sort((a, b) => {
        if (Boolean(a.isAudio) !== Boolean(b.isAudio)) return a.isAudio ? 1 : -1;
        return (b.at || 0) - (a.at || 0);
      });
      return arr[0] || null;
    }
    arr.sort(compareMedia);
    return arr[0] || null;
  }

  async function getBestMediaAsync(tabId, preferRecent) {
    const immediate = getBestMedia(tabId, preferRecent);
    if (immediate) return immediate;
    await sessionMediaReady;
    const restored = getBestMedia(tabId, preferRecent);
    if (restored) return restored;
    if (!api.storage || !api.storage.session) return null;
    return new Promise((resolve) => {
      try {
        api.storage.session.get(mediaStorageKey(tabId), (res) => {
          void (api.runtime && api.runtime.lastError);
          const items = (res && res[mediaStorageKey(tabId)]) || [];
          if (!Array.isArray(items) || items.length === 0) {
            resolve(null);
            return;
          }
          const sorted = items.slice().sort(preferRecent
            ? (a, b) => (Boolean(a.isAudio) !== Boolean(b.isAudio) ? (a.isAudio ? 1 : -1) : (b.at || 0) - (a.at || 0))
            : compareMedia);
          resolve(sorted[0] || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function queryPageVideo(tabId, timeoutMs) {
    return new Promise((resolve) => {
      if (!api.tabs || typeof api.tabs.sendMessage !== 'function') {
        resolve(null);
        return;
      }
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => done(null), typeof timeoutMs === 'number' ? timeoutMs : 250);
      if (timer && typeof timer.unref === 'function') timer.unref();
      try {
        const cb = (res) => {
          void (api.runtime && api.runtime.lastError);
          done(res || null);
        };
        const p = api.tabs.sendMessage.length >= 4
          ? api.tabs.sendMessage(tabId, { type: 'sdm-get-page-video' }, { frameId: 0 }, cb)
          : api.tabs.sendMessage(tabId, { type: 'sdm-get-page-video' }, cb);
        if (p && typeof p.then === 'function') {
          p.then((r) => done(r || null)).catch(() => done(null));
        }
      } catch (_) {
        done(null);
      }
    });
  }

  function isYouTubeUrl(url) {
    try {
      const h = new URL(url).hostname.toLowerCase();
      return h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be' || h.endsWith('.youtu.be') || h === 'youtube-nocookie.com' || h.endsWith('.youtube-nocookie.com');
    } catch (_) {
      return false;
    }
  }

  if (actionApi && actionApi.onClicked) {
    actionApi.onClicked.addListener((tab) => {
      if (!tab || !V.isCapturableUrl(tab.url)) return;
      const incognito = Boolean(tab.incognito);
      const fallbackTabTitle = V.cleanPageTitle(tab.title, tab.url);
      if (isYouTubeUrl(tab.url)) {
        V.openInSdm(tab.url, { incognito, pageTitle: fallbackTabTitle }).catch(() => {});
        return;
      }
      if (V.isSupportedVideoPage(tab.url) && !isInstagramStoryUrl(tab.url)) {
        queryPageVideo(tab.id).then((pageVideo) => {
          const resolvedTitle = V.cleanPageTitle(pageVideo && pageVideo.title, tab.url) || fallbackTabTitle;
          const pageThumbnail = (pageVideo && pageVideo.thumbnail) || '';
          return V.openInSdm(tab.url, { incognito, pageTitle: resolvedTitle, pageThumbnail });
        }).catch(() => {});
        return;
      }
      const isStory = isFacebookStoryUrl(tab.url) || isInstagramStoryUrl(tab.url);
      const isSocialFeed = isSocialFeedUrl(tab.url);
      const hasImmediateMedia = Boolean(getBestMedia(tab.id, isStory));
      const pageQueryBudget = (!isSocialFeed && hasImmediateMedia && fallbackTabTitle) ? 80 : 250;
      Promise.all([extractorsLoaded, queryPageVideo(tab.id, pageQueryBudget), getBestMediaAsync(tab.id, isStory)]).then(([, pageVideo, best]) => {
        const resolvedTitle = V.cleanPageTitle(pageVideo && pageVideo.title, tab.url) || fallbackTabTitle;
        const pageThumbnail = (pageVideo && pageVideo.thumbnail) || '';
        if (V.isSupportedVideoPage(tab.url) && !isInstagramStoryUrl(tab.url)) {
          return V.openInSdm(tab.url, { incognito, pageTitle: resolvedTitle, pageThumbnail });
        }
        if (pageVideo && pageVideo.url && V.isCapturableUrl(pageVideo.url)) {
          const audioUrl = (pageVideo.audioUrl && V.isCapturableUrl(pageVideo.audioUrl))
            ? pageVideo.audioUrl
            : findPairedAudioUrl(tab.id, pageVideo.url);
          return V.openInSdm(pageVideo.url, { incognito, referrer: tab.url, pageTitle: resolvedTitle, pageThumbnail, audioUrl });
        }
        if (best && V.isCapturableUrl(best.url)) {
          if (/tiktok\.com/i.test(tab.url)) {
            const tm = best.url.match(/[?&](?:item_id|video_id)=(\d{17,20})/);
            if (tm && tm[1]) {
              return V.openInSdm('https://www.tiktok.com/@tiktok/video/' + tm[1], {
                incognito,
                referrer: tab.url,
                pageTitle: resolvedTitle,
                pageThumbnail,
              });
            }
          }
          const audioUrl = !best.isProgressive ? findPairedAudioUrl(tab.id, best.url) : '';
          return V.openInSdm(best.url, {
            incognito,
            referrer: best.initiator || tab.url,
            pageTitle: resolvedTitle,
            pageThumbnail,
            audioUrl,
          });
        }
        return V.openInSdm(tab.url, { incognito, pageTitle: resolvedTitle, pageThumbnail });
      }).catch(() => {});
    });
  }

  const pendingResume = new Map();
  const pendingSuggests = new Map();
  const handled = new Set();
  const inFlight = new Set();
  const prePaused = new Set();
  const bypassUrls = new Map();
  const saveAsBypassUrls = new Map();
  const BYPASS_TTL_MS = 15000;
  const SAVE_AS_BYPASS_TTL_MS = 30000;

  function pruneMap(map, now) {
    for (const [k, exp] of map) {
      if (exp <= now) map.delete(k);
    }
  }

  function markBypass(url) {
    if (!url) return;
    const now = Date.now();
    pruneMap(bypassUrls, now);
    bypassUrls.set(url, now + BYPASS_TTL_MS);
  }

  function markSaveAsBypass(url) {
    if (!url) return;
    const now = Date.now();
    pruneMap(saveAsBypassUrls, now);
    saveAsBypassUrls.set(url, now + SAVE_AS_BYPASS_TTL_MS);
  }

  function hasLiveEntry(map, url) {
    if (!url) return false;
    const exp = map.get(url);
    if (!exp) return false;
    if (exp <= Date.now()) {
      map.delete(url);
      return false;
    }
    return true;
  }

  function isBypassed(url) {
    return hasLiveEntry(bypassUrls, url) || hasLiveEntry(saveAsBypassUrls, url);
  }

  function clearPendingResume(id) {
    const timer = pendingResume.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingResume.delete(id);
    }
  }

  function resumePrePaused(id) {
    clearPendingResume(id);
    if (!prePaused.delete(id)) return;
    try {
      api.downloads.resume(id, () => {
        void (api.runtime && api.runtime.lastError);
      });
    } catch (_) { /* ignore */ }
  }

  function flushSuggest(id, opts) {
    if (opts && typeof opts.suggest === 'function') opts.suggest();
    const pendingFn = pendingSuggests.get(id);
    if (pendingFn) {
      pendingSuggests.delete(id);
      pendingFn();
    }
  }

  function launchCapture(item, opts) {
    if (!item || handled.has(item.id)) {
      flushSuggest(item && item.id, opts);
      return;
    }
    handled.add(item.id);
    clearPendingResume(item.id);
    const wasPrePaused = prePaused.delete(item.id) || !!(opts && opts.prePaused);
    const finishSuggest = () => flushSuggest(item.id, opts);
    inFlight.add(item.id);
    V.captureDownload(item, Object.assign({}, opts, { prePaused: wasPrePaused, suggest: finishSuggest }))
      .catch(() => {
        finishSuggest();
      })
      .finally(() => {
        inFlight.delete(item.id);
        const t = setTimeout(() => handled.delete(item.id), 5000);
        if (t && typeof t.unref === 'function') t.unref();
      });
  }

  // On Chromium, onDeterminingFilename provides the resolved Content-Disposition
  // filename (whereas onCreated often sees an empty filename and a hash URL).
  const canCapture = (item) =>
    V.isCapturableUrl(item && (item.finalUrl || item.url))
    && (!item.finalUrl || V.isCapturableUrl(item.finalUrl))
    && (!item.url || V.isCapturableUrl(item.url));

  const syncBlockedBySettings = (item) => {
    const s = V.getSettingsSync();
    if (!s) return false;
    if (!s.enabled) return true;
    return s.minSizeMB > 0 && item.fileSize > 0 && item.fileSize < s.minSizeMB * 1048576;
  };

  if (api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'sdm-tab-url') {
        const tabId = sender && sender.tab && sender.tab.id;
        const url = msg.url || (sender && sender.tab && sender.tab.url) || '';
        applyTabAction(tabId, url);
        extractorsLoaded
          .then(() => {
            applyTabAction(tabId, url);
            scheduleExtractorSyncIfStale(() => applyTabAction(tabId, url));
          })
          .catch(() => {});
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'sdm-record-stream') {
        const tabId = sender && sender.tab && sender.tab.id;
        recordDetectedStream(tabId, msg);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'sdm-get-media') {
        const tabId = msg.tabId;
        const map = tabMedia.get(tabId);
        if (map && map.size > 0) {
          const items = Array.from(map.values()).sort(compareMedia);
          sendResponse({ items });
          return;
        }
        if (api.storage && api.storage.session) {
          api.storage.session.get(mediaStorageKey(tabId), (res) => {
            void (api.runtime && api.runtime.lastError);
            const items = (res && res[mediaStorageKey(tabId)]) || [];
            sendResponse({ items });
          });
          return true;
        }
        sendResponse({ items: [] });
        return;
      }
      if (msg.type === 'sdm-mark-save-as') {
        if (Array.isArray(msg.urls)) {
          for (const u of msg.urls) markSaveAsBypass(u);
        }
        sendResponse({ ok: true });
        return;
      }
      if (msg.type !== 'sdm-capture-click') return;
      const incognito = Boolean(sender && sender.tab && sender.tab.incognito);
      if (incognito) {
        sendResponse({ ok: false });
        return;
      }
      const referrer = msg.referrer || (sender && sender.tab && sender.tab.url) || '';
      V.captureClick(msg.url, referrer, { filename: msg.filename, incognito: false })
        .then((ok) => {
          if (!ok) markBypass(msg.url);
          sendResponse({ ok });
        })
        .catch(() => {
          markBypass(msg.url);
          sendResponse({ ok: false });
        });
      return true;
    });
  }

  if (api.downloads.onDeterminingFilename) {
    api.downloads.onCreated.addListener((item) => {
      if (!item || (item.state && item.state !== 'in_progress') || item.incognito) return;
      // Forced-path saves (e.g. Save Page As / canvas Save Image As) already have a filename
      // at creation time; let onDeterminingFilename handle anything that still routes through it.
      if (item.filename) return;
      if (handled.has(item.id) || !canCapture(item) || V.isBrowserHandledDownload(item)) return;
      if (isBypassed(item.url) || isBypassed(item.finalUrl) || syncBlockedBySettings(item)) return;
      // Only pre-pause once response headers/metadata have arrived; pausing earlier
      // can stall response headers and delay onDeterminingFilename.
      if (!item.mime && !item.finalUrl && !(item.fileSize > 0)) return;

      prePaused.add(item.id);
      try {
        api.downloads.pause(item.id, () => {
          const err = api.runtime && api.runtime.lastError;
          if (err) {
            prePaused.delete(item.id);
            clearPendingResume(item.id);
          }
        });
      } catch (_) {
        prePaused.delete(item.id);
      }
      const timer = setTimeout(() => {
        pendingResume.delete(item.id);
        resumePrePaused(item.id);
      }, 3000);
      pendingResume.set(item.id, timer);
    });

    api.downloads.onDeterminingFilename.addListener((item, suggest) => {
      let suggested = false;
      const doneSuggest = () => {
        if (suggested) return;
        suggested = true;
        try { suggest(); } catch (_) { /* ignore */ }
      };

      if (!item || (item.state && item.state !== 'in_progress') || item.incognito
          || !canCapture(item) || V.isBrowserHandledDownload(item)
          || isBypassed(item.url) || isBypassed(item.finalUrl) || syncBlockedBySettings(item)) {
        resumePrePaused(item && item.id);
        doneSuggest();
        return;
      }
      if (inFlight.has(item.id)) {
        const guard = setTimeout(doneSuggest, 12000);
        pendingSuggests.set(item.id, () => {
          clearTimeout(guard);
          doneSuggest();
        });
        return true;
      }
      if (handled.has(item.id)) {
        doneSuggest();
        return;
      }

      clearPendingResume(item.id);
      const wasPrePaused = prePaused.has(item.id);
      if (!wasPrePaused) {
        prePaused.add(item.id);
        try {
          api.downloads.pause(item.id, () => {
            const err = api.runtime && api.runtime.lastError;
            if (err) prePaused.delete(item.id);
          });
        } catch (_) {
          prePaused.delete(item.id);
        }
      }
      const guard = setTimeout(doneSuggest, 12000);
      launchCapture(item, {
        prePaused: wasPrePaused,
        suggest: () => {
          clearTimeout(guard);
          doneSuggest();
        },
      });
      return true;
    });
  }

  function setupMenu() {
    V.getSettings().catch(() => {});
    V.syncExtractors().catch(() => {});
    try {
      api.contextMenus.removeAll(() => {
        api.contextMenus.create({
          id: 'sdm-download',
          title: 'Download with SDM',
          contexts: ['page', 'link', 'video', 'audio', 'image'],
        });
      });
    } catch (_) { /* menus unavailable */ }
  }
  if (api.runtime.onInstalled) api.runtime.onInstalled.addListener(setupMenu);
  if (api.runtime.onStartup) api.runtime.onStartup.addListener(setupMenu);

  if (api.contextMenus && api.contextMenus.onClicked) {
    api.contextMenus.onClicked.addListener((info, tab) => {
      if (info.menuItemId !== 'sdm-download') return;
      if (tab && tab.incognito) return;
      const target = [info.linkUrl, info.srcUrl, info.pageUrl].find(V.isCapturableUrl);
      if (target) {
        V.captureLink(target, info.pageUrl, {
          incognito: Boolean(tab && tab.incognito),
          openDialog: target === info.pageUrl || V.isSupportedVideoPage(target),
        }).catch(() => {});
      }
    });
  }
})();
