// Direct download-link interceptor: catches unambiguous file links and
// `<a download>` clicks in the page before Chrome creates a download item.
(function () {
  'use strict';

  const api = typeof chrome !== 'undefined' ? chrome : null;
  if (!api || !api.runtime) return;
  const inIncognito = Boolean(api.extension && api.extension.inIncognitoContext);

  const LOCAL_DECRYPT_URL_RE = /^https?:\/\/(?:[^/]+\.)?limewire\.com\/decrypt\//i;
  const DIRECT_DOWNLOAD_EXT_RE = /\.(?:zip|7z|rar|tar|gz|tgz|bz2|tbz2|xz|txz|zst|lz4|exe|msi|msix|dmg|pkg|deb|rpm|appimage|apk|xapk|iso|img|cab|whl|jar|xpi|crx|ova|ovf|vdi|vmdk|nupkg|flatpak|snap)$/i;
  const WEB_VIEWER_PATH_RE = /\/(?:blob|tree|commit|commits|compare|pull|issues|wiki|edit|blame)\//i;
  const BROWSER_EXT_RE = /\.(?:png|jpe?g|jpe|jfif|gif|webp|svgz?|avif|bmp|ico|cur|tiff?|heic|heif|jxl|apng|html?|xhtml|mhtml?|shtml)$/i;

  const settings = { enabled: true, minSizeMB: 0 };
  let bypassNextClick = false;

  try {
    if (api.storage && api.storage.local) {
      const defaults = { enabled: true, minSizeMB: 0 };
      api.storage.local.get(defaults, (v) => {
        void api.runtime.lastError;
        if (v) Object.assign(settings, v);
      });
      if (api.storage.onChanged) {
        api.storage.onChanged.addListener((changes, area) => {
          if (area !== 'local') return;
          if ('enabled' in changes) settings.enabled = !!changes.enabled.newValue;
          if ('minSizeMB' in changes) settings.minSizeMB = Number(changes.minSizeMB.newValue) || 0;
        });
      }
    }
  } catch (_) { /* ignore */ }

  function isCapturableUrl(url) {
    return /^https?:\/\//i.test(url || '') && !LOCAL_DECRYPT_URL_RE.test(url);
  }

  function isBrowserAssetName(name) {
    return !!name && BROWSER_EXT_RE.test(String(name).split(/[\\/]/).pop().trim());
  }

  function isDirectDownloadLink(url, hasDownloadAttr, downloadFilename) {
    if (!isCapturableUrl(url)) return false;
    if (downloadFilename && isBrowserAssetName(downloadFilename)) return false;
    try {
      const pathname = new URL(url).pathname;
      if (hasDownloadAttr) {
        return !(!downloadFilename && BROWSER_EXT_RE.test(pathname));
      }
      if (WEB_VIEWER_PATH_RE.test(pathname) || BROWSER_EXT_RE.test(pathname)) return false;
      return DIRECT_DOWNLOAD_EXT_RE.test(pathname);
    } catch (_) {
      return false;
    }
  }

  function notifyBackground(msg) {
    try {
      api.runtime.sendMessage(msg, () => {
        void (api.runtime && api.runtime.lastError);
      });
    } catch (_) { /* ignore */ }
  }

  function collectMediaUrls(target) {
    if (!target || typeof target.closest !== 'function') return [];
    const urls = new Set();
    const add = (u) => {
      if (typeof u === 'string' && isCapturableUrl(u)) urls.add(u);
    };
    const img = target.closest('img, input[type="image"]');
    if (img) {
      add(img.currentSrc);
      add(img.src);
      const pic = img.closest('picture');
      if (pic) {
        for (const s of pic.querySelectorAll('source[srcset]')) {
          for (const part of String(s.getAttribute('srcset') || '').split(',')) {
            const raw = part.trim().split(/\s+/)[0];
            if (!raw) continue;
            try { add(new URL(raw, location.href).href); } catch (_) { /* ignore */ }
          }
        }
      }
    }
    const media = target.closest('video, audio');
    if (media) {
      add(media.currentSrc);
      add(media.src);
      for (const s of media.querySelectorAll('source[src]')) {
        add(s.src || s.getAttribute('src'));
      }
    }
    return Array.from(urls);
  }

  function sendToBackground(msg) {
    return new Promise((resolve) => {
      try {
        api.runtime.sendMessage(msg, (res) => {
          if (api.runtime.lastError) resolve(null);
          else resolve(res || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function fallbackClick(anchor, href) {
    const tmp = document.createElement('a');
    tmp.href = href;
    if (anchor.hasAttribute('download')) {
      tmp.setAttribute('download', anchor.getAttribute('download') || '');
    }
    const target = anchor.getAttribute('target');
    if (target) tmp.setAttribute('target', target);
    const rel = anchor.getAttribute('rel');
    if (rel) tmp.setAttribute('rel', rel);
    tmp.style.display = 'none';
    const host = document.body || document.documentElement;
    if (!host) {
      location.assign(href);
      return;
    }
    host.appendChild(tmp);
    bypassNextClick = true;
    try {
      tmp.click();
    } finally {
      bypassNextClick = false;
      tmp.remove();
    }
  }

  let lastSentUrl = '';
  function reportTopUrl(force) {
    if (window !== window.top) return;
    const u = location.href;
    if (!u || (!force && u === lastSentUrl)) return;
    lastSentUrl = u;
    notifyBackground({ type: 'sdm-tab-url', url: u });
  }

  function collectPageMediaStreams() {
    const urls = [];
    const seen = new Set();
    const add = (raw) => {
      if (typeof raw !== 'string') return;
      let resolved = '';
      try {
        resolved = new URL(raw, location.href).href;
      } catch (_) {
        return;
      }
      if (!isCapturableUrl(resolved) || seen.has(resolved)) return;
      seen.add(resolved);
      urls.push(resolved);
    };
    for (const el of document.querySelectorAll('video, source')) {
      if (el.tagName === 'VIDEO') {
        add(el.currentSrc);
        add(el.src);
      } else if (el.closest('video')) {
        add(el.src || el.getAttribute('src'));
      }
    }
    return urls;
  }

  let lastFrameSig = '';
  function collectPageSubtitles() {
    const out = [];
    const seen = new Set();
    try {
      for (const el of document.querySelectorAll('track[src]')) {
        const kind = (el.getAttribute('kind') || '').trim().toLowerCase();
        if (kind && kind !== 'subtitles' && kind !== 'captions') continue;
        const src = el.src || el.getAttribute('src') || '';
        if (!isCapturableUrl(src) || seen.has(src)) continue;
        seen.add(src);
        const extMatch = src.split(/[?#]/)[0].match(/\.(vtt|srt)$/i);
        out.push({
          url: src,
          lang: (el.srclang || el.getAttribute('srclang') || '').trim(),
          name: (el.label || el.getAttribute('label') || '').trim(),
          ext: extMatch ? extMatch[1].toLowerCase() : '',
        });
        if (out.length >= 20) break;
      }
    } catch (_) { /* ignore */ }
    return out;
  }

  function isUsableThumbUrl(u) {
    if (!isCapturableUrl(u)) return false;
    const low = u.toLowerCase();
    if (low.includes('/rsrc.php/') || low.includes('fb_icon') || low.includes('emoji.php') || /\/(?:favicon|logo|icon|avatar)s?[._/-]/i.test(low)) {
      return false;
    }
    return true;
  }

  function resolveThumbUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const u = new URL(trimmed, location.href).href;
      return isUsableThumbUrl(u) ? u : '';
    } catch (_) {
      return '';
    }
  }

  function findActiveVideoEl() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    if (videos.length === 1) return videos[0];
    let best = videos[0];
    let bestScore = -1;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    for (const v of videos) {
      const r = v.getBoundingClientRect ? v.getBoundingClientRect() : null;
      if (!r) continue;
      const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const area = ix * iy;
      const playing = !v.paused && v.currentTime > 0 ? 1.5 : 1;
      const score = area * playing;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function collectPageThumbnail() {
    try {
      const videoEl = findActiveVideoEl();
      if (videoEl) {
        const poster = resolveThumbUrl(videoEl.poster || videoEl.getAttribute('poster') || '');
        if (poster) return poster;

        if (typeof videoEl.getBoundingClientRect === 'function') {
          const vr = videoEl.getBoundingClientRect();
          if (vr.width >= 80 && vr.height >= 80) {
            let bestUrl = '';
            let bestArea = 0;
            for (const img of document.querySelectorAll('img')) {
              const u = resolveThumbUrl(img.currentSrc || img.src || '');
              if (!u) continue;
              const r = img.getBoundingClientRect();
              if (r.width < 120 || r.height < 120) continue;
              if (img.naturalWidth > 0 && img.naturalWidth < 120) continue;
              const ix = Math.max(0, Math.min(r.right, vr.right) - Math.max(r.left, vr.left));
              const iy = Math.max(0, Math.min(r.bottom, vr.bottom) - Math.max(r.top, vr.top));
              const area = ix * iy;
              if (area > bestArea) {
                bestArea = area;
                bestUrl = u;
              }
            }
            if (bestUrl) return bestUrl;
          }
        }

        let node = videoEl;
        for (let i = 0; i < 6 && node && node !== document.body; i++) {
          if (i > 0 && node.querySelectorAll && node.querySelectorAll('video').length > 1) break;
          if (typeof getComputedStyle === 'function') {
            try {
              const bg = getComputedStyle(node).backgroundImage || '';
              const bm = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
              if (bm && bm[1]) {
                const u = resolveThumbUrl(bm[1]);
                if (u) return u;
              }
            } catch (_) { /* ignore */ }
          }
          if (i > 0 && node.querySelectorAll) {
            for (const img of node.querySelectorAll('img')) {
              if (img.naturalWidth > 0 && img.naturalWidth < 160) continue;
              const u = resolveThumbUrl(img.currentSrc || img.src || '');
              if (u) return u;
            }
          }
          node = node.parentElement;
        }
      }

      const meta = document.querySelector('meta[property="og:image:secure_url"], meta[property="og:image"], meta[name="twitter:image"], meta[name="twitter:image:src"], link[rel="image_src"]');
      if (meta) {
        const u = resolveThumbUrl(meta.content || meta.href || meta.getAttribute('content') || meta.getAttribute('href') || '');
        if (u) return u;
      }
    } catch (_) { /* ignore */ }
    return '';
  }

  function reportFrameMedia(force) {
    const mediaUrls = collectPageMediaStreams();
    const subtitles = collectPageSubtitles();
    const title = typeof document.title === 'string' ? document.title.trim() : '';
    const thumbnail = collectPageThumbnail();
    const sig = title + '\n' + thumbnail + '\n' + mediaUrls.join('\n') + '\n--\n' + subtitles.map((s) => s.url).join('\n');
    if (!force && sig === lastFrameSig) return;
    lastFrameSig = sig;
    if (!title && !thumbnail && mediaUrls.length === 0 && subtitles.length === 0) return;
    notifyBackground({
      type: 'sdm-frame-media',
      title,
      thumbnail,
      frameUrl: location.href,
      mediaUrls,
      subtitles,
    });
  }

  reportTopUrl(true);
  document.addEventListener('__sdm_manifest__', (e) => {
    try {
      const data = e && typeof e.detail === 'string' ? JSON.parse(e.detail) : null;
      if (!data || !isCapturableUrl(data.url)) return;
      notifyBackground({
        type: 'sdm-detected-manifest',
        url: data.url,
        kind: data.kind || 'hls',
        isMaster: !!data.isMaster,
        title: typeof document.title === 'string' ? document.title.trim() : '',
        thumbnail: collectPageThumbnail(),
        frameUrl: location.href,
      });
    } catch (_) { /* ignore */ }
  });
  document.addEventListener('__sdm_subtitle__', (e) => {
    try {
      const data = e && typeof e.detail === 'string' ? JSON.parse(e.detail) : null;
      if (!data || !isCapturableUrl(data.url)) return;
      notifyBackground({
        type: 'sdm-detected-subtitle',
        url: data.url,
        ext: data.ext || '',
        lang: data.lang || '',
        name: data.name || '',
        ignore: !!data.ignore,
        frameUrl: location.href,
      });
    } catch (_) { /* ignore */ }
  });
  if (window === window.top) {
    if (typeof navigation !== 'undefined' && typeof navigation.addEventListener === 'function') {
      navigation.addEventListener('navigatesuccess', () => reportTopUrl(false));
    }
    window.addEventListener('DOMContentLoaded', () => { reportTopUrl(true); reportFrameMedia(false); }, true);
    window.addEventListener('pageshow', () => { reportTopUrl(true); reportFrameMedia(false); }, true);
    window.addEventListener('popstate', () => reportTopUrl(false), true);
    window.addEventListener('hashchange', () => reportTopUrl(false), true);
    window.addEventListener('yt-navigate-finish', () => reportTopUrl(true), true);
  } else {
    window.addEventListener('DOMContentLoaded', () => reportFrameMedia(false), true);
    window.addEventListener('pageshow', () => reportFrameMedia(false), true);
  }
  document.addEventListener('loadedmetadata', (e) => {
    if (e && e.target && e.target.tagName === 'VIDEO') reportFrameMedia(false);
  }, true);
  document.addEventListener('play', (e) => {
    if (e && e.target && e.target.tagName === 'VIDEO') reportFrameMedia(false);
  }, true);

  if (api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'sdm-probe-frame') return;
      sendResponse({
        title: typeof document.title === 'string' ? document.title.trim() : '',
        thumbnail: collectPageThumbnail(),
        frameUrl: location.href,
        mediaUrls: collectPageMediaStreams(),
        subtitles: collectPageSubtitles(),
      });
    });
  }

  if (inIncognito) return;

  document.addEventListener('contextmenu', (e) => {
    if (!settings.enabled) return;
    const urls = collectMediaUrls(e.target);
    if (urls.length > 0) {
      notifyBackground({ type: 'sdm-mark-save-as', urls });
    }
  }, true);

  document.addEventListener('click', (e) => {
    if (bypassNextClick || e.defaultPrevented || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (!settings.enabled || settings.minSizeMB > 0) return;

    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = typeof a.href === 'string' ? a.href : (a.href && a.href.baseVal) || '';
    const hasDownload = a.hasAttribute('download');
    const downloadName = hasDownload ? (a.getAttribute('download') || '') : '';
    if (!isDirectDownloadLink(href, hasDownload, downloadName)) return;

    e.preventDefault();
    e.stopPropagation();

    sendToBackground({
      type: 'sdm-capture-click',
      url: href,
      referrer: location.href,
      filename: downloadName,
    }).then((res) => {
      if (!res || !res.ok) {
        fallbackClick(a, href);
      }
    });
  }, false);
})();
