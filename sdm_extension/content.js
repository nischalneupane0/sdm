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

  reportTopUrl(true);

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__sdm_stream !== true) return;
    const url = typeof e.data.url === 'string' ? e.data.url : '';
    if (!isCapturableUrl(url)) return;
    notifyBackground({
      type: 'sdm-record-stream',
      url,
      kind: e.data.kind === 'DASH' ? 'DASH' : (e.data.kind === 'MP4' ? 'MP4' : 'HLS'),
      isMaster: Boolean(e.data.isMaster),
      isProgressive: Boolean(e.data.isProgressive),
      isHd: Boolean(e.data.isHd),
      initiator: typeof e.data.initiator === 'string' && isCapturableUrl(e.data.initiator) ? e.data.initiator : location.href,
    });
  }, false);

  if (window === window.top) {
    if (typeof navigation !== 'undefined' && typeof navigation.addEventListener === 'function') {
      navigation.addEventListener('navigatesuccess', () => reportTopUrl(false));
    }
    window.addEventListener('DOMContentLoaded', () => reportTopUrl(true), true);
    window.addEventListener('pageshow', () => reportTopUrl(true), true);
    window.addEventListener('popstate', () => reportTopUrl(false), true);
    window.addEventListener('hashchange', () => reportTopUrl(false), true);
    window.addEventListener('yt-navigate-finish', () => reportTopUrl(true), true);

    function findActiveVideo() {
      const videos = Array.from(document.querySelectorAll('video'));
      let best = null;
      let bestScore = 0;
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      for (const v of videos) {
        const r = v.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        const area = ix * iy;
        if (area <= 0) continue;
        const playing = !v.paused && v.currentTime > 0 ? 1.5 : 1;
        const score = area * playing;
        if (score > bestScore) {
          bestScore = score;
          best = v;
        }
      }
      return best;
    }

    function findCardContainer(videoEl) {
      if (!videoEl || !videoEl.closest) return null;
      return videoEl.closest(
        '[data-e2e="recommend-list-item-container"], [data-e2e="feed-video"], [data-e2e="browse-video"], shreddit-post, article'
      );
    }

    function extractTikTokVideoId(el) {
      if (!el) return '';
      const candidates = [
        el.id,
        el.getAttribute && el.getAttribute('data-id'),
        el.getAttribute && el.getAttribute('data-aweme-id'),
        el.getAttribute && el.getAttribute('data-video-id'),
        el.getAttribute && el.getAttribute('data-item-id'),
      ];
      for (const raw of candidates) {
        if (!raw) continue;
        const m = String(raw).match(/(?:^|[^0-9])(\d{17,20})(?:[^0-9]|$)/);
        if (m) return m[1];
      }
      return '';
    }

    function findTikTokHandle(handleScope) {
      if (!handleScope || !handleScope.querySelector) return 'tiktok';
      const uidEl = handleScope.querySelector('[data-e2e="video-author-uniqueid"], [data-e2e="browse-username"]');
      if (uidEl && uidEl.textContent) {
        const clean = uidEl.textContent.trim().replace(/^@/, '').replace(/[^a-zA-Z0-9._-]/g, '');
        if (clean) return clean;
      }
      const authorLink = handleScope.querySelector('a[href^="/@"]');
      if (authorLink) {
        const hm = (authorLink.getAttribute('href') || '').match(/^\/@([^/?#]+)/);
        if (hm && hm[1]) return hm[1];
      }
      return 'tiktok';
    }

    function extractTikTokUrl(videoEl, container) {
      let node = videoEl;
      for (let i = 0; i < 20 && node && node !== document.body; i++) {
        if (node.querySelectorAll && i > 0 && node.querySelectorAll('video').length > 1) break;
        if (node.querySelector) {
          const link = node.querySelector('a[href*="/video/"], a[href*="/photo/"]');
          if (link && link.href && isCapturableUrl(link.href)) {
            return link.href.split('?')[0];
          }
          // Check node itself and any descendant wrapper/data element carrying a TikTok video ID.
          let vidId = extractTikTokVideoId(node);
          if (!vidId) {
            const idEl = node.querySelector('[id^="xgwrapper-"], [data-aweme-id], [data-video-id], [data-item-id], [data-id]');
            if (idEl) vidId = extractTikTokVideoId(idEl);
          }
          if (vidId) {
            const handle = findTikTokHandle(container || node.parentElement || document);
            return 'https://www.tiktok.com/@' + handle + '/video/' + vidId;
          }
        }
        node = node.parentElement;
      }

      // Check overlapping xgwrapper elements on the page (handles sibling/portal layouts).
      if (videoEl && videoEl.getBoundingClientRect) {
        const vr = videoEl.getBoundingClientRect();
        let bestId = '';
        let bestArea = 0;
        for (const el of document.querySelectorAll('[id^="xgwrapper-"], [data-aweme-id], [data-video-id], [data-item-id]')) {
          const id = extractTikTokVideoId(el);
          if (!id) continue;
          const r = el.getBoundingClientRect();
          const ix = Math.max(0, Math.min(r.right, vr.right) - Math.max(r.left, vr.left));
          const iy = Math.max(0, Math.min(r.bottom, vr.bottom) - Math.max(r.top, vr.top));
          const area = ix * iy;
          if (area > bestArea) {
            bestArea = area;
            bestId = id;
          }
        }
        if (bestId) {
          return 'https://www.tiktok.com/@' + findTikTokHandle(container || document) + '/video/' + bestId;
        }
      }

      for (const src of [videoEl && videoEl.currentSrc, videoEl && videoEl.src]) {
        if (!src) continue;
        const pm = String(src).match(/[?&](?:item_id|video_id)=(\d{17,20})/);
        if (pm) return 'https://www.tiktok.com/@tiktok/video/' + pm[1];
      }
      return '';
    }

    function decodeFacebookStoryHints() {
      const specificNums = [];
      const storySegs = [];
      const bucketSegs = [];
      const segs = location.pathname.split('/').filter(Boolean);
      // `/stories/<bucketId>/<storyBase64Id>/`: only fall back to `<bucketId>` when
      // there is no specific story segment, otherwise `<bucketId>` can match an earlier
      // story from the same person's bucket.
      const hasStorySeg = segs.length >= 3 && segs[2].length >= 6;
      for (let i = segs.length - 1; i >= 1; i--) {
        let seg = segs[i];
        try { seg = decodeURIComponent(seg); } catch (_) { /* ignore */ }
        if (seg.length < 6) continue;
        const isBucket = hasStorySeg && i === 1;
        if (isBucket) {
          bucketSegs.push(seg);
          continue;
        }
        storySegs.push(seg);
        try {
          const b64 = seg.replace(/-/g, '+').replace(/_/g, '/');
          const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
          const decoded = atob(padded);
          const nums = decoded.match(/\d{10,22}/g) || [];
          for (let j = nums.length - 1; j >= 0; j--) {
            if (j === nums.length - 1) specificNums.push(nums[j]);
            else storySegs.push(nums[j]);
          }
        } catch (_) { /* ignore */ }
      }
      return Array.from(new Set(specificNums.concat(storySegs).concat(hasStorySeg ? [] : bucketSegs)));
    }

    function extractFacebookStoryMedia(videoEl) {
      for (const src of [videoEl && videoEl.currentSrc, videoEl && videoEl.src]) {
        if (src && isCapturableUrl(src)) return { url: src, audioUrl: '', thumbnail: '' };
      }
      const hints = decodeFacebookStoryHints();
      // Synchronously query sniffer.js's retained GraphQL story payloads via shared DOM dataset
      // (CustomEvent.detail doesn't cross Chrome's ISOLATED <-> MAIN worlds).
      try {
        const root = document.documentElement;
        if (root && root.dataset) {
          root.dataset.sdmFbHints = JSON.stringify(hints);
          delete root.dataset.sdmFbUrl;
          delete root.dataset.sdmFbAudioUrl;
          delete root.dataset.sdmFbThumbUrl;
          window.dispatchEvent(new Event('__sdm_query_fb_story'));
          const foundUrl = root.dataset.sdmFbUrl || '';
          const foundAudio = root.dataset.sdmFbAudioUrl || '';
          const foundThumb = root.dataset.sdmFbThumbUrl || '';
          delete root.dataset.sdmFbHints;
          delete root.dataset.sdmFbUrl;
          delete root.dataset.sdmFbAudioUrl;
          delete root.dataset.sdmFbThumbUrl;
          if (foundUrl && isCapturableUrl(foundUrl)) {
            return {
              url: foundUrl,
              audioUrl: isCapturableUrl(foundAudio) ? foundAudio : '',
              thumbnail: isCapturableUrl(foundThumb) ? foundThumb : '',
            };
          }
        }
      } catch (_) { /* ignore */ }

      if (hints.length === 0) return { url: '', audioUrl: '', thumbnail: '' };
      const keys = ['"progressive_url":"', '"browser_native_hd_url":"', '"playable_url_quality_hd":"', '"browser_native_sd_url":"', '"playable_url":"'];
      const scripts = document.querySelectorAll('script[type="application/json"], script:not([src])');
      for (const hint of hints) {
        for (const sc of scripts) {
          const txt = sc.textContent || '';
          if (txt.length < 100 || !txt.includes('fbcdn.net') || !txt.includes(hint)) continue;
          const hit = txt.indexOf(hint);
          let end = Math.min(txt.length, hit + 32000);
          for (const marker of ['"id":"Uzpf', '"__typename":"Story"']) {
            const next = txt.indexOf(marker, hit + 120);
            if (next !== -1 && next < end) end = next;
          }
          const slice = txt.slice(hit, end);
          for (const key of keys) {
            const idx = slice.indexOf(key);
            if (idx === -1) continue;
            const start = idx + key.length;
            const qEnd = slice.indexOf('"', start);
            if (qEnd === -1 || qEnd - start > 2500) continue;
            const raw = slice.slice(start, qEnd).replace(/\\\//g, '/').replace(/\\u0025/gi, '%').replace(/\\u0026/gi, '&');
            if (isCapturableUrl(raw)) return { url: raw, audioUrl: '', thumbnail: '' };
          }
        }
      }
      return { url: '', audioUrl: '', thumbnail: '' };
    }

    function extractInstagramStoryMedia(videoEl) {
      for (const src of [videoEl && videoEl.currentSrc, videoEl && videoEl.src]) {
        if (src && isCapturableUrl(src)) return { url: src, audioUrl: '', thumbnail: '' };
      }
      const segs = location.pathname.split('/').filter(Boolean);
      const storyId = segs.slice(1).reverse().find((s) => /^\d{15,22}$/.test(s)) || '';
      try {
        const root = document.documentElement;
        if (root && root.dataset) {
          root.dataset.sdmIgStoryId = storyId;
          delete root.dataset.sdmIgUrl;
          delete root.dataset.sdmIgAudioUrl;
          delete root.dataset.sdmIgThumbUrl;
          window.dispatchEvent(new Event('__sdm_query_ig_story'));
          const foundUrl = root.dataset.sdmIgUrl || '';
          const foundAudio = root.dataset.sdmIgAudioUrl || '';
          const foundThumb = root.dataset.sdmIgThumbUrl || '';
          delete root.dataset.sdmIgStoryId;
          delete root.dataset.sdmIgUrl;
          delete root.dataset.sdmIgAudioUrl;
          delete root.dataset.sdmIgThumbUrl;
          if (foundUrl && isCapturableUrl(foundUrl)) {
            return {
              url: foundUrl,
              audioUrl: isCapturableUrl(foundAudio) ? foundAudio : '',
              thumbnail: isCapturableUrl(foundThumb) ? foundThumb : '',
            };
          }
        }
      } catch (_) { /* ignore */ }
      return { url: '', audioUrl: '', thumbnail: '' };
    }

    function findPermalinkInContainer(videoEl) {
      const host = (location.hostname || '').toLowerCase();
      if (host.includes('facebook.com') && location.pathname.toLowerCase().startsWith('/stories/')) {
        return extractFacebookStoryMedia(videoEl);
      }
      if (host.includes('instagram.com') && location.pathname.toLowerCase().startsWith('/stories/')) {
        return extractInstagramStoryMedia(videoEl);
      }
      if (!videoEl) return '';
      const container = findCardContainer(videoEl);

      if (host.includes('tiktok.com')) {
        return extractTikTokUrl(videoEl, container);
      }

      if (host.includes('reddit.com') && container && container.getAttribute) {
        const perm = container.getAttribute('permalink');
        if (perm) {
          try {
            const full = new URL(perm, location.origin).href;
            if (isCapturableUrl(full)) return full;
          } catch (_) { /* ignore */ }
        }
      }

      let selector = '';
      if (host.includes('facebook.com')) {
        selector = 'a[href*="/reel/"], a[href*="/watch/?v="], a[href*="/videos/"], a[href*="/share/v/"], a[href*="/share/r/"], a[href*="/video/"]';
      } else if (host.includes('instagram.com')) {
        selector = 'a[href*="/reel/"], a[href*="/p/"], a[href*="/tv/"], a[href*="/stories/"]';
      } else if (host.includes('x.com') || host.includes('twitter.com')) {
        selector = 'a[href*="/status/"]';
      } else if (host.includes('reddit.com')) {
        selector = 'a[href*="/comments/"]';
      }
      if (!selector) return '';

      let node = videoEl;
      for (let i = 0; i < 15 && node; i++) {
        const link = node.querySelector && node.querySelector(selector);
        if (link && link.href && isCapturableUrl(link.href)) {
          return link.href;
        }
        if (container && node === container) break;
        node = node.parentElement;
      }

      const ogUrl = document.querySelector('meta[property="og:url"]');
      if (ogUrl && ogUrl.content && isCapturableUrl(ogUrl.content)) {
        return ogUrl.content;
      }
      return '';
    }

    const BARE_SITE_TITLE_RE = /^(?:facebook|facebook watch|watch|reels|tiktok|tiktok\s*[-|–—]\s*make your day|instagram|x|twitter|youtube|reddit|home)$/i;
    const FB_UI_NOISE_RE = /^(?:like|comment|share|follow|following|send|more|see more|see less|original audio|audio|reels?|watch|sponsored|suggested for you|add a comment|write a comment|reply|hide|save|saved|copy link|\d+(?:\.\d+)?[kmb]?|\d+:\d+|·|•|verified account|verified)$/i;

    function escapeRe(s) {
      return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function stripSiteSuffix(t) {
      const candidates = [];
      const ogSite = document.querySelector('meta[property="og:site_name"], meta[name="application-name"]');
      if (ogSite && ogSite.content) {
        const s = String(ogSite.content).trim();
        if (s.length >= 2) candidates.push(s);
      }
      const host = (location.hostname || '').toLowerCase().replace(/^www\./, '');
      const label = host.split('.')[0] || '';
      if (label.length >= 3) candidates.push(label);

      let out = t;
      for (const site of candidates) {
        const re = new RegExp('\\s*[-|–—·•]\\s*' + escapeRe(site) + '\\s*$', 'i');
        const next = out.replace(re, '').trim();
        if (next && next.length >= 2 && !BARE_SITE_TITLE_RE.test(next)) {
          out = next;
        }
      }
      return out;
    }

    function cleanTitle(s) {
      let t = String(s || '')
        .replace(/\s+/g, ' ')
        .replace(/\s*(?:\.{2,}|…)?\s*(?:see more|see less)\s*$/i, '')
        .replace(/\s*(?:\.{3,}|…)\s*$/, '')
        .trim();
      if (!t) return '';
      t = t.replace(/^\(\d+\+?\)\s*/, '').trim();
      if (!t || BARE_SITE_TITLE_RE.test(t)) return '';
      const stripped = t.replace(/\s*[-|–—]\s*(?:facebook|tiktok|instagram|youtube|reddit|twitter|x)\s*$/i, '').trim();
      if (stripped && !BARE_SITE_TITLE_RE.test(stripped)) t = stripped;
      t = stripSiteSuffix(t);
      if (BARE_SITE_TITLE_RE.test(t)) return '';
      if (t.length > 100) {
        const cut = t.slice(0, 100);
        const lastSpace = cut.lastIndexOf(' ');
        t = (lastSpace > 60 ? cut.slice(0, lastSpace) : cut).trim();
      }
      return t;
    }

    function isInsideUiChrome(el) {
      if (!el || !el.closest) return false;
      return Boolean(el.closest('[role="navigation"], [role="banner"], [role="toolbar"], [aria-label*="Like"], [aria-label*="Comment"], [aria-label*="Share"], [aria-label*="Audio"], [aria-label*="Follow"]'));
    }

    function findFacebookReelTitle(videoEl, container) {
      const candidates = [];
      let authorFallback = '';

      // Walk upward from the active <video> so we match the current reel's overlay
      // container (Facebook Reels doesn't use <article> or a fixed data-e2e wrapper).
      let node = videoEl;
      for (let i = 0; i < 20 && node && node !== document.body; i++) {
        if (node.querySelectorAll) {
          // Stop climbing if this ancestor contains multiple distinct videos and we already have a caption.
          if (candidates.length > 0 && node.querySelectorAll('video').length > 1) break;

          const msg = node.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
          if (msg) {
            const t = cleanTitle(msg.textContent);
            if (t) return t;
          }

          for (const el of node.querySelectorAll('[dir="auto"], span[class]')) {
            if (isInsideUiChrome(el)) continue;
            // Skip nested elements whose parent is also a caption block with more text.
            if (el.children && el.children.length > 3) continue;
            const raw = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (raw.length < 4 || FB_UI_NOISE_RE.test(raw)) continue;
            if (/^[\d.,\s:kmbKMB·•]+$/.test(raw)) continue;
            // Skip pure "Original audio" strings with creator name after them only if short.
            const t = cleanTitle(raw);
            if (!t) continue;
            // A real caption usually has spaces and isn't just a short button/handle label.
            const inLinkOrHeading = el.closest && el.closest('h1, h2, h3, strong, a[role="link"][href*="/profile"], a[role="link"][href*="facebook.com/"]');
            if (inLinkOrHeading) {
              if (!authorFallback && t.length >= 3 && t.length <= 60) authorFallback = t;
              continue;
            }
            if (t.length >= 10 && /\s/.test(t)) {
              candidates.push(t);
            } else if (!authorFallback && t.length >= 4) {
              authorFallback = t;
            }
          }

          if (candidates.length > 0) {
            // Return the longest clean caption found at the closest enclosing reel container.
            candidates.sort((a, b) => b.length - a.length);
            return candidates[0];
          }
        }
        if (container && node === container) break;
        node = node.parentElement;
      }

      // Check Facebook's og:description / meta description on direct /reel/<id> pages.
      const metaDesc = document.querySelector('meta[property="og:description"], meta[name="description"]');
      if (metaDesc && metaDesc.content) {
        const t = cleanTitle(metaDesc.content);
        if (t) return t;
      }

      return authorFallback || '';
    }

    function findActiveVideoTitle(videoEl) {
      const host = (location.hostname || '').toLowerCase();
      const container = findCardContainer(videoEl);

      if (host.includes('tiktok.com') && videoEl) {
        let node = videoEl;
        for (let i = 0; i < 15 && node; i++) {
          if (node.querySelector) {
            const desc = node.querySelector('[data-e2e="video-desc"], [data-e2e="browse-video-desc"]');
            if (desc) {
              const t = cleanTitle(desc.textContent);
              if (t) return t;
            }
          }
          if (container && node === container) break;
          node = node.parentElement;
        }
        const uidScope = container || document;
        const uidEl = uidScope.querySelector && uidScope.querySelector('[data-e2e="video-author-uniqueid"], [data-e2e="browse-username"]');
        if (uidEl && uidEl.textContent) {
          const t = cleanTitle(uidEl.textContent);
          if (t) return t;
        }
      }

      if (host.includes('facebook.com') && location.pathname.toLowerCase().startsWith('/stories/')) {
        // 1) Look for the author name overlaid at the top of the active story card (NOT the left sidebar!).
        if (videoEl && typeof videoEl.getBoundingClientRect === 'function') {
          const vr = videoEl.getBoundingClientRect();
          if (vr.width >= 120 && vr.height >= 120) {
            for (const el of document.querySelectorAll('a[role="link"] span, h2 a, strong a, header a span')) {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if (r.left < vr.left - 60 || r.right > vr.right + 60) continue;
              if (r.top < vr.top - 40 || r.top > vr.top + 140) continue;
              const raw = String(el.textContent || '').replace(/\s+/g, ' ').trim();
              if (!raw || /^\d+\s*[smhdw]$/i.test(raw)) continue;
              const author = cleanTitle(raw);
              if (author && !FB_UI_NOISE_RE.test(author) && author.length >= 2 && author.length <= 50) {
                return cleanTitle(author + ' Story');
              }
            }
          }
        }
        // 2) Fallback: match the active story bucket ID in the left "All stories" tray.
        const segs = location.pathname.split('/').filter(Boolean);
        const bucketId = segs.length >= 2 ? segs[1] : '';
        const activeLink = (bucketId && document.querySelector('a[href*="/stories/' + bucketId + '"]'))
          || document.querySelector('[aria-current="page"]');
        if (activeLink) {
          for (const el of activeLink.querySelectorAll('span, strong')) {
            const raw = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!raw || /^\d+\s*[smhdw]$/i.test(raw) || /^\d+\s+new/i.test(raw)) continue;
            const author = cleanTitle(raw);
            if (author && !FB_UI_NOISE_RE.test(author) && author.length >= 2 && author.length <= 50) {
              return cleanTitle(author + ' Story');
            }
          }
        }
      }

      if (host.includes('facebook.com') && videoEl) {
        const fbTitle = findFacebookReelTitle(videoEl, container);
        if (fbTitle) return fbTitle;
      }

      if (host.includes('instagram.com') && location.pathname.toLowerCase().startsWith('/stories/')) {
        const parts = location.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && parts[1] && parts[1] !== 'highlights') {
          return cleanTitle(parts[1] + ' Story');
        }
      }

      const og = document.querySelector('meta[property="og:title"], meta[name="twitter:title"]');
      if (og && og.content) {
        const t = cleanTitle(og.content);
        if (t) return t;
      }
      return cleanTitle(document.title);
    }

    function isUsableThumbUrl(u) {
      if (!isCapturableUrl(u)) return false;
      const low = u.toLowerCase();
      if (low.includes('/rsrc.php/') || low.includes('fb_icon') || low.includes('emoji.php')) return false;
      return true;
    }

    function findOverlappingPosterImage(videoEl) {
      if (!videoEl || typeof videoEl.getBoundingClientRect !== 'function') return '';
      const vr = videoEl.getBoundingClientRect();
      if (vr.width < 80 || vr.height < 80) return '';
      let bestUrl = '';
      let bestArea = 0;
      const imgs = document.querySelectorAll('img');
      for (const img of imgs) {
        const raw = img.currentSrc || img.src || '';
        if (!raw) continue;
        let url = '';
        try { url = new URL(raw, location.href).href; } catch (_) { continue; }
        if (!isUsableThumbUrl(url)) continue;
        const r = img.getBoundingClientRect();
        if (r.width < 120 || r.height < 120) continue;
        if (img.naturalWidth > 0 && img.naturalWidth < 120) continue;
        const ix = Math.max(0, Math.min(r.right, vr.right) - Math.max(r.left, vr.left));
        const iy = Math.max(0, Math.min(r.bottom, vr.bottom) - Math.max(r.top, vr.top));
        const area = ix * iy;
        if (area > bestArea) {
          bestArea = area;
          bestUrl = url;
        }
      }
      return bestUrl;
    }

    function findTikTokVideoThumbnail(videoEl, resolvedUrl) {
      const host = (location.hostname || '').toLowerCase();
      if (!host.includes('tiktok.com')) return '';
      // 1) Query sniffer.js's TikTok API + SSR rehydration JSON cache by exact video ID.
      const urlToCheck = resolvedUrl || location.href;
      const vidMatch = String(urlToCheck).match(/\/(?:video|photo)\/(\d{17,20})/)
        || String(urlToCheck).match(/[?&](?:item_id|video_id)=(\d{17,20})/);
      const vid = vidMatch ? vidMatch[1] : '';
      if (vid) {
        try {
          const root = document.documentElement;
          if (root && root.dataset) {
            root.dataset.sdmTtVid = vid;
            delete root.dataset.sdmTtThumbUrl;
            window.dispatchEvent(new Event('__sdm_query_tt_thumb'));
            const found = root.dataset.sdmTtThumbUrl || '';
            delete root.dataset.sdmTtVid;
            delete root.dataset.sdmTtThumbUrl;
            if (isUsableThumbUrl(found)) return found;
          }
        } catch (_) { /* ignore */ }
      }
      // 2) Walk up from active <video> within the single video card for any TikTok cover <img>
      //    (even if hidden with opacity:0 / display:none while playing) or CSS background-image.
      let node = videoEl;
      for (let i = 0; i < 12 && node && node !== document.body; i++) {
        if (i > 0 && node.querySelectorAll && node.querySelectorAll('video').length > 1) break;
        if (node.querySelectorAll) {
          for (const img of node.querySelectorAll('img')) {
            if (img.closest && img.closest('[data-e2e*="avatar"], [class*="Avatar"]')) continue;
            const raw = img.currentSrc || img.src || '';
            if (!raw) continue;
            let u = '';
            try { u = new URL(raw, location.href).href; } catch (_) { continue; }
            if (!isUsableThumbUrl(u) || /avt-|avatar/i.test(u)) continue;
            if (/tiktokcdn|tiktokv|byteoversea/i.test(u)) return u;
          }
          for (const pic of node.querySelectorAll('picture source[srcset]')) {
            const first = String(pic.getAttribute('srcset') || '').split(',')[0].trim().split(/\s+/)[0];
            if (!first) continue;
            try {
              const u = new URL(first, location.href).href;
              if (isUsableThumbUrl(u) && !/avt-|avatar/i.test(u)) return u;
            } catch (_) { /* ignore */ }
          }
        }
        try {
          const bg = getComputedStyle(node).backgroundImage || '';
          const bm = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
          if (bm && bm[1] && isUsableThumbUrl(bm[1]) && !/avt-|avatar/i.test(bm[1])) return bm[1];
        } catch (_) { /* ignore */ }
        node = node.parentElement;
      }
      return '';
    }

    function findActiveVideoThumbnail(videoEl, resolvedUrl) {
      if (videoEl && videoEl.poster) {
        try {
          const u = new URL(videoEl.poster, location.href).href;
          if (isUsableThumbUrl(u)) return u;
        } catch (_) { /* ignore */ }
      }
      const ttThumb = findTikTokVideoThumbnail(videoEl, resolvedUrl);
      if (ttThumb) return ttThumb;
      const domPoster = findOverlappingPosterImage(videoEl);
      if (domPoster) return domPoster;
      const meta = document.querySelector('meta[property="og:image"], meta[name="twitter:image"], meta[property="og:image:secure_url"]');
      if (meta && meta.content) {
        try {
          const u = new URL(meta.content, location.href).href;
          if (isUsableThumbUrl(u)) return u;
        } catch (_) { /* ignore */ }
      }
      return '';
    }

    if (api.runtime.onMessage) {
      api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'sdm-get-page-video') return;
        const activeVideo = findActiveVideo();
        const found = findPermalinkInContainer(activeVideo);
        const url = typeof found === 'string' ? found : (found && found.url) || '';
        const audioUrl = (found && typeof found === 'object' && found.audioUrl) ? found.audioUrl : '';
        const foundThumb = (found && typeof found === 'object' && found.thumbnail) ? found.thumbnail : '';
        const title = findActiveVideoTitle(activeVideo);
        const thumbnail = foundThumb || findActiveVideoThumbnail(activeVideo, url);
        sendResponse({ url: url || '', audioUrl, title: title || '', thumbnail: thumbnail || '' });
      });
    }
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
