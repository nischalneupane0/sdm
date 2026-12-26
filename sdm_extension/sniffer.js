// Runs in the page's MAIN world (all frames) to detect HLS (#EXTM3U) and
// DASH (<MPD) manifests via hls.js hooks, fetch(), and XMLHttpRequest.
(function () {
  'use strict';
  if (window.__sdmSnifferInstalled) return;
  if (document.contentType && !/html/i.test(document.contentType)) return;
  window.__sdmSnifferInstalled = true;

  const SKIP_CT_RE = /^(?:image\/|font\/|video\/|audio\/|text\/css|text\/javascript|application\/javascript|application\/x-javascript|application\/json|application\/wasm|application\/pdf|application\/zip)/i;
  const SKIP_URL_RE = /\.(?:js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|ts|m4s|mp4|webm|mkv|mp3|m4a|vtt|srt|pdf)(?:[?#]|$)/i;
  const reported = new Set();

  function normalizeUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      const u = new URL(raw, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.href;
    } catch (_) {
      return '';
    }
  }

  function reportStream(url, kind, isMaster, extra) {
    if (!url || !kind) return;
    const key = kind + ':' + (isMaster ? '1:' : '0:') + url;
    if (reported.has(key)) return;
    if (reported.size > 200) reported.clear();
    reported.add(key);
    try {
      window.postMessage(Object.assign({
        __sdm_stream: true,
        url,
        kind,
        isMaster: Boolean(isMaster),
        initiator: location.href,
      }, extra || {}), '*');
    } catch (_) { /* ignore */ }
  }

  const IS_FACEBOOK = /(?:^|\.)facebook\.com$/i.test(location.hostname || '');
  const IS_INSTAGRAM = /(?:^|\.)instagram\.com$/i.test(location.hostname || '');
  const IS_TIKTOK = /(?:^|\.)tiktok\.com$/i.test(location.hostname || '');
  const fbGraphqlPayloads = [];
  const igApiPayloads = [];
  const ttThumbsById = new Map(); // videoId -> originCover/cover URL
  const FB_URL_KEYS = [
    '"progressive_url":"',
    '"browser_native_hd_url":"',
    '"playable_url_quality_hd":"',
    '"browser_native_sd_url":"',
    '"playable_url":"',
  ];

  function unescapeFbUrl(raw) {
    return String(raw || '')
      .replace(/\\\//g, '/')
      .replace(/\\u0025/gi, '%')
      .replace(/\\u0026/gi, '&')
      .replace(/&amp;/gi, '&');
  }

  function extractFbUrlsFromSlice(text, startPos, maxLen) {
    const slice = text.slice(startPos, startPos + maxLen);
    const out = [];
    for (const key of FB_URL_KEYS) {
      let pos = 0;
      let hits = 0;
      while (hits < 4) {
        const idx = slice.indexOf(key, pos);
        if (idx === -1) break;
        const start = idx + key.length;
        const end = slice.indexOf('"', start);
        if (end === -1 || end - start > 2500) break;
        pos = end + 1;
        const u = normalizeUrl(unescapeFbUrl(slice.slice(start, end)));
        if (!u || !u.includes('fbcdn.net')) continue;
        // Look briefly after progressive_url for "quality":"HD"
        const after = slice.slice(end, Math.min(slice.length, end + 160));
        const isHd = key.includes('_hd_') || /"quality"\s*:\s*"HD"/i.test(after);
        out.push({ url: u, isHd });
        hits++;
      }
    }
    return out;
  }

  function decodeEfgInfo(url) {
    try {
      const u = new URL(url);
      const efg = u.searchParams.get('efg') || '';
      if (!efg || typeof atob !== 'function') return { isAudio: false, videoId: '' };
      const b64 = efg.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const dec = atob(padded);
      let tag = '';
      let videoId = '';
      try {
        const parsed = JSON.parse(dec);
        if (parsed && typeof parsed.vencode_tag === 'string') tag = parsed.vencode_tag;
        if (parsed && parsed.video_id != null) videoId = String(parsed.video_id);
      } catch (_) {
        const vm = dec.match(/"video_id"\s*:\s*"?(\d+)"?/i);
        if (vm && vm[1]) videoId = vm[1];
        tag = dec.replace(/"video_id"\s*:\s*"?\d+"?/gi, '');
      }
      if (!tag) tag = dec.replace(/"video_id"\s*:\s*"?\d+"?/gi, '');
      const isAudio = /(?:audio|heaac|aac|opus)/i.test(tag) && !/(?:h264|avc1|vp9|av01|hevc|hvc1|progressive)/i.test(tag);
      return { isAudio, videoId };
    } catch (_) {
      return { isAudio: false, videoId: '' };
    }
  }

  function stripFbRange(raw) {
    try {
      const u = new URL(raw);
      u.searchParams.delete('bytestart');
      u.searchParams.delete('byteend');
      return u.href;
    } catch (_) {
      return raw;
    }
  }

  function unescapeDashXml(raw) {
    return String(raw || '')
      .replace(/\\"/g, '"')
      .replace(/\\\//g, '/')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '')
      .replace(/\\t/g, ' ')
      .replace(/\\u003[cC]/g, '<')
      .replace(/\\u003[eE]/g, '>')
      .replace(/\\u0026/gi, '&')
      .replace(/\\u0025/gi, '%')
      .replace(/&amp;/g, '&');
  }

  function isMetaCdnUrl(u) {
    return Boolean(u && (u.includes('fbcdn.net') || u.includes('cdninstagram.com')));
  }

  function extractDashPairFromXml(xml) {
    if (!xml || !xml.includes('<BaseURL>') || !isMetaCdnUrl(xml)) return null;
    let bestVideo = null;
    let bestAudio = null;
    const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let m;
    while ((m = repRe.exec(xml)) !== null) {
      const attrs = m[1] || '';
      const body = m[2] || '';
      const baseMatch = body.match(/<BaseURL[^>]*>([\s\S]*?)<\/BaseURL>/i);
      if (!baseMatch || !baseMatch[1]) continue;
      const u = normalizeUrl(stripFbRange(baseMatch[1].trim()));
      if (!isMetaCdnUrl(u)) continue;
      const bw = parseInt((attrs.match(/\bbandwidth="(\d+)"/i) || [])[1] || '0', 10) || 0;
      const height = parseInt((attrs.match(/\bheight="(\d+)"/i) || [])[1] || '0', 10) || 0;
      const mime = ((attrs.match(/\bmimeType="([^"]+)"/i) || [])[1] || '').toLowerCase();
      const codecs = ((attrs.match(/\bcodecs="([^"]+)"/i) || [])[1] || '').toLowerCase();
      const efgInfo = decodeEfgInfo(u);
      const isAudio = mime.startsWith('audio/')
        || (!mime.startsWith('video/') && height === 0 && (efgInfo.isAudio || /^(?:mp4a|opus|ac-?3|ec-?3)/i.test(codecs)));
      if (isAudio) {
        if (!bestAudio || bw > bestAudio.bw) bestAudio = { url: u, bw };
      } else {
        const score = height * 1000000 + bw;
        if (!bestVideo || score > bestVideo.score) bestVideo = { url: u, score };
      }
    }
    if (!bestVideo) return null;
    return { url: bestVideo.url, audioUrl: bestAudio ? bestAudio.url : '' };
  }

  function extractDashPairFromSlice(text, startPos, maxLen) {
    const slice = text.slice(startPos, startPos + maxLen);
    let idx = slice.indexOf('"dash_manifest":"');
    let keyLen = '"dash_manifest":"'.length;
    if (idx === -1) {
      idx = slice.indexOf('"video_dash_manifest":"');
      keyLen = '"video_dash_manifest":"'.length;
    }
    if (idx === -1) return null;
    const start = idx + keyLen;
    // Scan until unescaped closing quote of the JSON string value.
    let end = start;
    while (end < slice.length && end - start < 40000) {
      const ch = slice[end];
      if (ch === '\\') {
        end += 2;
        continue;
      }
      if (ch === '"') break;
      end++;
    }
    if (end <= start || end >= slice.length) return null;
    return extractDashPairFromXml(unescapeDashXml(slice.slice(start, end)));
  }

  const FB_THUMB_PATTERNS = [
    /"preferred_thumbnail"\s*:\s*\{[\s\S]{0,300}?"uri"\s*:\s*"([^"]+)"/i,
    /"thumbnailImage"\s*:\s*\{[\s\S]{0,200}?"uri"\s*:\s*"([^"]+)"/i,
    /"first_frame_thumbnail"\s*:\s*"([^"]+)"/i,
    /"preview_image"\s*:\s*\{[\s\S]{0,200}?"uri"\s*:\s*"([^"]+)"/i,
    /"full_width_image"\s*:\s*\{[\s\S]{0,200}?"uri"\s*:\s*"([^"]+)"/i,
  ];

  function extractFbThumbFromSlice(text, startPos, maxLen) {
    const slice = text.slice(startPos, startPos + maxLen);
    for (const re of FB_THUMB_PATTERNS) {
      const m = slice.match(re);
      if (!m || !m[1] || m[1].length > 2500) continue;
      const u = normalizeUrl(unescapeFbUrl(m[1]));
      if (u && u.includes('fbcdn.net') && !u.includes('/rsrc.php/')) return u;
    }
    return '';
  }

  function inspectFacebookGraphql(text) {
    if (!IS_FACEBOOK || !text || !text.includes('fbcdn.net')) return;
    const hasVideoField = FB_URL_KEYS.some((k) => text.includes(k)) || text.includes('"dash_manifest":"');
    if (!hasVideoField) return;
    // Retain recent GraphQL video payloads in memory so SPA navigation across
    // pre-fetched Facebook Stories (#1 -> #9) never loses the story's MP4/DASH URL.
    fbGraphqlPayloads.unshift(text);
    if (fbGraphqlPayloads.length > 20) fbGraphqlPayloads.pop();

    // Do not push all pre-fetched Story Tray items (e.g. bucket_count=9) into tabMedia
    // when browsing /stories/: those belong to other people's stories and would pollute fallback.
    if (!location.pathname.toLowerCase().startsWith('/stories/')) {
      const found = extractFbUrlsFromSlice(text, 0, Math.min(text.length, 400000));
      found.sort((a, b) => Number(b.isHd) - Number(a.isHd));
      for (const item of found.slice(0, 4)) {
        reportStream(item.url, 'MP4', false, { isProgressive: true, isHd: item.isHd });
      }
    }
  }

  function findStoryBounds(txt, hit) {
    const maxForward = Math.min(txt.length, hit + 40000);
    // Stop at the start of the next story object so we never bleed into a neighbor story.
    let end = maxForward;
    for (const marker of ['"id":"Uzpf', '"__typename":"Story"']) {
      const next = txt.indexOf(marker, hit + 120);
      if (next !== -1 && next < end) end = next;
    }
    // Find the start of the current story object (at most 12 KB back) so a backward fallback
    // also cannot cross into the previous person's story.
    const minBack = Math.max(0, hit - 12000);
    let start = minBack;
    for (const marker of ['"id":"Uzpf', '"__typename":"Story"']) {
      const prev = txt.lastIndexOf(marker, hit);
      if (prev !== -1 && prev >= minBack && prev > start) start = prev;
    }
    return { start, end };
  }

  function queryFbStoryFromSources(hints, sources) {
    for (const hint of hints) {
      for (const txt of sources) {
        let searchFrom = 0;
        while (searchFrom < txt.length) {
          const hit = txt.indexOf(hint, searchFrom);
          if (hit === -1) break;
          searchFrom = hit + hint.length;
          const { start, end } = findStoryBounds(txt, hit);
          // 1) Search strictly forward inside the current story first (id -> attachments -> media).
          // 2) Only if nothing follows `hit`, search from the current story's own `start` boundary.
          const ranges = [
            [hit, end - hit],
            [start, end - start],
          ];
          for (const [rStart, rLen] of ranges) {
            if (rLen <= 0) continue;
            const thumbUrl = extractFbThumbFromSlice(txt, rStart, rLen);
            const found = extractFbUrlsFromSlice(txt, rStart, rLen);
            if (found.length > 0) {
              found.sort((a, b) => Number(b.isHd) - Number(a.isHd));
              if (found[0].isHd) {
                return { url: found[0].url, audioUrl: '', thumbUrl };
              }
              const dash = extractDashPairFromSlice(txt, rStart, rLen);
              if (dash && dash.url && dash.audioUrl) {
                return { url: dash.url, audioUrl: dash.audioUrl, thumbUrl };
              }
              return { url: found[0].url, audioUrl: '', thumbUrl };
            }
            const dash = extractDashPairFromSlice(txt, rStart, rLen);
            if (dash && dash.url) {
              return { url: dash.url, audioUrl: dash.audioUrl || '', thumbUrl };
            }
          }
        }
      }
    }
    return null;
  }

  function findActiveVideoInMainWorld() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestScore = 0;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 1;
    for (const v of videos) {
      if (!v || typeof v.getBoundingClientRect !== 'function') continue;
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

  function extractFbFromReactFiber(videoEl) {
    const result = { videoId: '', url: '', audioUrl: '', thumbUrl: '' };
    if (!videoEl || typeof videoEl !== 'object') return result;
    let fiberKey = '';
    try {
      fiberKey = Object.keys(videoEl).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) || '';
    } catch (_) {
      return result;
    }
    if (!fiberKey) return result;

    const seen = new Set();
    const scanObj = (obj, depth) => {
      if (!obj || typeof obj !== 'object' || depth > 5 || seen.has(obj) || seen.size > 250) return;
      seen.add(obj);
      if (Array.isArray(obj)) {
        for (let i = 0; i < Math.min(obj.length, 10); i++) scanObj(obj[i], depth + 1);
        return;
      }
      if (!result.videoId) {
        for (const k of ['videoID', 'videoId', 'video_id']) {
          const v = obj[k];
          if ((typeof v === 'string' || typeof v === 'number') && /^\d{10,22}$/.test(String(v))) {
            result.videoId = String(v);
            break;
          }
        }
      }
      if (!result.url) {
        for (const k of ['browser_native_hd_url', 'playable_url_quality_hd', 'progressive_url', 'browser_native_sd_url', 'playable_url', 'hdSrc', 'sdSrc']) {
          const v = obj[k];
          if (typeof v === 'string' && isMetaCdnUrl(v)) {
            const u = normalizeUrl(stripFbRange(v));
            if (u) {
              result.url = u;
              break;
            }
          }
        }
      }
      if (!result.url) {
        for (const k of ['dash_manifest', 'dash_manifest_xml_string', 'dashManifest']) {
          const v = obj[k];
          if (typeof v === 'string' && v.includes('<BaseURL>') && isMetaCdnUrl(v)) {
            const pair = extractDashPairFromXml(v);
            if (pair && pair.url) {
              result.url = pair.url;
              if (pair.audioUrl) result.audioUrl = pair.audioUrl;
              break;
            }
          }
        }
      }
      if (!result.thumbUrl) {
        const pt = obj.preferred_thumbnail && obj.preferred_thumbnail.image && obj.preferred_thumbnail.image.uri;
        const ti = obj.thumbnailImage && obj.thumbnailImage.uri;
        const ft = obj.first_frame_thumbnail;
        const pi = obj.preview_image && obj.preview_image.uri;
        for (const raw of [pt, ti, ft, pi]) {
          if (typeof raw === 'string' && isMetaCdnUrl(raw) && !raw.includes('/rsrc.php/')) {
            const u = normalizeUrl(raw);
            if (u) {
              result.thumbUrl = u;
              break;
            }
          }
        }
      }
      for (const k of ['videoData', 'video', 'media', 'story', 'card', 'implementations', 'videoDeliveryResponseFragment', 'videoDeliveryResponseResult', 'progressive_urls', 'metadata', 'item', 'data', 'videoPlayerController', 'playerOrigin']) {
        if (obj[k] && typeof obj[k] === 'object') {
          scanObj(obj[k], depth + 1);
        }
      }
    };

    let fiber = videoEl[fiberKey];
    for (let hop = 0; hop < 30 && fiber; hop++) {
      if (fiber.memoizedProps) scanObj(fiber.memoizedProps, 0);
      if (result.url && result.thumbUrl && result.videoId) break;
      fiber = fiber.return;
    }
    return result;
  }

  let lastFbStoryPath = location.pathname;
  let lastFbStoryNavPerf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
  if (IS_FACEBOOK && typeof history !== 'undefined' && history.pushState) {
    const trackNav = () => {
      if (location.pathname !== lastFbStoryPath) {
        lastFbStoryPath = location.pathname;
        lastFbStoryNavPerf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
      }
    };
    const origPush = history.pushState;
    history.pushState = function () {
      const ret = origPush.apply(this, arguments);
      trackNav();
      return ret;
    };
    const origReplace = history.replaceState;
    history.replaceState = function () {
      const ret = origReplace.apply(this, arguments);
      trackNav();
      return ret;
    };
    window.addEventListener('popstate', trackNav);
  }

  if (IS_FACEBOOK) {
    window.addEventListener('__sdm_query_fb_story', () => {
      try {
        const root = document.documentElement;
        if (!root || !root.dataset) return;
        let hints = [];
        try {
          const parsed = JSON.parse(root.dataset.sdmFbHints || '[]');
          if (Array.isArray(parsed)) hints = parsed.filter((h) => typeof h === 'string' && h.length >= 6);
        } catch (_) { /* ignore */ }

        // Pass 0: read the exact active <video> element's React Fiber props first!
        // This directly identifies the currently playing story video and never picks
        // a previously watched Feed/Reel/earlier story video.
        const activeVid = findActiveVideoInMainWorld();
        const fiberInfo = extractFbFromReactFiber(activeVid);
        if (fiberInfo.url) {
          root.dataset.sdmFbUrl = fiberInfo.url;
          if (fiberInfo.audioUrl) root.dataset.sdmFbAudioUrl = fiberInfo.audioUrl;
          else delete root.dataset.sdmFbAudioUrl;
          if (fiberInfo.thumbUrl) root.dataset.sdmFbThumbUrl = fiberInfo.thumbUrl;
          else delete root.dataset.sdmFbThumbUrl;
          return;
        }
        if (fiberInfo.videoId) {
          hints = [fiberInfo.videoId].concat(hints.filter((h) => h !== fiberInfo.videoId));
        }

        const sources = fbGraphqlPayloads.slice();
        for (const sc of document.querySelectorAll('script[type="application/json"], script:not([src])')) {
          const t = sc.textContent || '';
          if (t.length >= 100 && t.includes('fbcdn.net')) sources.push(t);
        }
        // Pass 1: look strictly inside the exact story/video object matching fiber videoId or story ID.
        const matched = queryFbStoryFromSources(hints, sources);
        if (matched && matched.url) {
          root.dataset.sdmFbUrl = matched.url;
          if (matched.audioUrl) root.dataset.sdmFbAudioUrl = matched.audioUrl;
          else delete root.dataset.sdmFbAudioUrl;
          const thumb = matched.thumbUrl || fiberInfo.thumbUrl;
          if (thumb) root.dataset.sdmFbThumbUrl = thumb;
          else delete root.dataset.sdmFbThumbUrl;
          return;
        }
        // Pass 2: check Performance API resources — STRICTLY matching fiberInfo.videoId when known,
        // or only resources loaded after switching to the current story (never older watched videos!).
        if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
          const entries = performance.getEntriesByType('resource') || [];
          let pickedVideo = null;
          const audioByVid = new Map();
          for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            const name = entry && entry.name;
            if (!name || !name.includes('fbcdn.net')) continue;
            if (!/\.mp4(?:[?#]|$)/i.test(name) && !name.includes('/o1/v/')) continue;
            const info = decodeEfgInfo(name);
            const clean = stripFbRange(name);
            if (info.isAudio) {
              if (info.videoId && !audioByVid.has(info.videoId)) audioByVid.set(info.videoId, clean);
              continue;
            }
            if (fiberInfo.videoId) {
              if (info.videoId !== fiberInfo.videoId) continue;
            } else if (lastFbStoryNavPerf > 0 && typeof entry.startTime === 'number' && entry.startTime < lastFbStoryNavPerf - 1500) {
              continue;
            }
            if (!pickedVideo) {
              pickedVideo = { url: clean, videoId: info.videoId };
            }
          }
          if (pickedVideo) {
            root.dataset.sdmFbUrl = pickedVideo.url;
            const matchedAudio = pickedVideo.videoId ? audioByVid.get(pickedVideo.videoId) : '';
            if (matchedAudio) root.dataset.sdmFbAudioUrl = matchedAudio;
            else delete root.dataset.sdmFbAudioUrl;
            if (fiberInfo.thumbUrl) root.dataset.sdmFbThumbUrl = fiberInfo.thumbUrl;
            else delete root.dataset.sdmFbThumbUrl;
            return;
          }
        }
      } catch (_) { /* ignore */ }
    });
  }

  function inspectInstagramApiJson(text) {
    if (!IS_INSTAGRAM || !text || text.length < 100 || !isMetaCdnUrl(text)) return;
    if (!text.includes('"video_versions"') && !text.includes('"video_dash_manifest"') && !text.includes('"dash_manifest"')) return;
    igApiPayloads.unshift(text);
    if (igApiPayloads.length > 20) igApiPayloads.pop();
  }

  function extractIgVideoVersionFromSlice(slice) {
    const key = '"video_versions":[';
    const idx = slice.indexOf(key);
    if (idx === -1) return '';
    const arrSlice = slice.slice(idx + key.length, idx + key.length + 12000);
    const endBracket = arrSlice.indexOf(']');
    const block = endBracket !== -1 ? arrSlice.slice(0, endBracket) : arrSlice;
    let bestUrl = '';
    let bestScore = -1;
    const objRe = /\{[^{}]{10,3000}\}/g;
    let m;
    while ((m = objRe.exec(block)) !== null) {
      const obj = m[0];
      const um = obj.match(/"url"\s*:\s*"([^"]+)"/);
      if (!um || !um[1]) continue;
      const u = normalizeUrl(stripFbRange(unescapeFbUrl(um[1])));
      if (!isMetaCdnUrl(u)) continue;
      const w = parseInt((obj.match(/"width"\s*:\s*(\d+)/) || [])[1] || '0', 10) || 0;
      const h = parseInt((obj.match(/"height"\s*:\s*(\d+)/) || [])[1] || '0', 10) || 0;
      const score = w * h;
      if (score > bestScore) {
        bestScore = score;
        bestUrl = u;
      }
    }
    return bestUrl;
  }

  function extractIgThumbFromSlice(slice) {
    const key = '"image_versions2"';
    const idx = slice.indexOf(key);
    if (idx === -1) return '';
    const block = slice.slice(idx, idx + 8000);
    const um = block.match(/"url"\s*:\s*"([^"]+)"/);
    if (!um || !um[1]) return '';
    const u = normalizeUrl(unescapeFbUrl(um[1]));
    return isMetaCdnUrl(u) ? u : '';
  }

  function findIgStoryBounds(txt, hit) {
    const maxForward = Math.min(txt.length, hit + 32000);
    // Stop before the next story item (`"pk":"<15+ digits>"`) so we never bleed into a neighbor story.
    const nextPkRe = /"pk"\s*:\s*"?\d{15,22}"?/g;
    nextPkRe.lastIndex = hit + 40;
    let end = maxForward;
    const nm = nextPkRe.exec(txt);
    if (nm && nm.index < end) end = nm.index;
    const minBack = Math.max(0, hit - 10000);
    let start = minBack;
    const prevSlice = txt.slice(minBack, hit);
    let lastPk = -1;
    const prevPkRe = /"pk"\s*:\s*"?\d{15,22}"?/g;
    let pm;
    while ((pm = prevPkRe.exec(prevSlice)) !== null) {
      lastPk = minBack + pm.index;
    }
    if (lastPk >= minBack) start = lastPk;
    return { start, end };
  }

  function queryIgStoryFromSources(storyId, sources) {
    if (!storyId) return null;
    for (const txt of sources) {
      let searchFrom = 0;
      while (searchFrom < txt.length) {
        const hit = txt.indexOf(storyId, searchFrom);
        if (hit === -1) break;
        searchFrom = hit + storyId.length;
        const { start, end } = findIgStoryBounds(txt, hit);
        const ranges = [
          [hit, end - hit],
          [start, end - start],
        ];
        for (const [rStart, rLen] of ranges) {
          if (rLen <= 0) continue;
          const slice = txt.slice(rStart, rStart + rLen);
          const thumbUrl = extractIgThumbFromSlice(slice);
          const videoUrl = extractIgVideoVersionFromSlice(slice);
          if (videoUrl) {
            return { url: videoUrl, audioUrl: '', thumbUrl };
          }
          const dash = extractDashPairFromSlice(txt, rStart, rLen);
          if (dash && dash.url) {
            return { url: dash.url, audioUrl: dash.audioUrl || '', thumbUrl };
          }
        }
      }
    }
    return null;
  }

  if (IS_INSTAGRAM) {
    window.addEventListener('__sdm_query_ig_story', () => {
      try {
        const root = document.documentElement;
        if (!root || !root.dataset) return;
        const storyId = String(root.dataset.sdmIgStoryId || '').trim();
        delete root.dataset.sdmIgUrl;
        delete root.dataset.sdmIgAudioUrl;
        delete root.dataset.sdmIgThumbUrl;
        const sources = igApiPayloads.slice();
        for (const sc of document.querySelectorAll('script[type="application/json"], script:not([src])')) {
          const t = sc.textContent || '';
          if (t.length >= 100 && isMetaCdnUrl(t)) sources.push(t);
        }
        const matched = queryIgStoryFromSources(storyId, sources);
        if (matched && matched.url) {
          root.dataset.sdmIgUrl = matched.url;
          if (matched.audioUrl) root.dataset.sdmIgAudioUrl = matched.audioUrl;
          if (matched.thumbUrl) root.dataset.sdmIgThumbUrl = matched.thumbUrl;
          return;
        }
        // Fallback: most recent cdninstagram.com / fbcdn.net video resource in Performance API
        // paired with its matching audio track via efg.video_id.
        if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
          const entries = performance.getEntriesByType('resource') || [];
          let pickedVideo = null;
          const audioByVid = new Map();
          for (let i = entries.length - 1; i >= 0; i--) {
            const name = entries[i] && entries[i].name;
            if (!isMetaCdnUrl(name)) continue;
            if (!/\.mp4(?:[?#]|$)/i.test(name) && !name.includes('/o1/v/')) continue;
            const info = decodeEfgInfo(name);
            const clean = stripFbRange(name);
            if (info.isAudio) {
              if (info.videoId && !audioByVid.has(info.videoId)) audioByVid.set(info.videoId, clean);
              continue;
            }
            if (!pickedVideo) pickedVideo = { url: clean, videoId: info.videoId };
          }
          if (pickedVideo) {
            root.dataset.sdmIgUrl = pickedVideo.url;
            const matchedAudio = pickedVideo.videoId ? audioByVid.get(pickedVideo.videoId) : '';
            if (matchedAudio) root.dataset.sdmIgAudioUrl = matchedAudio;
          }
        }
      } catch (_) { /* ignore */ }
    });
  }

  function inspectTikTokApiJson(text) {
    if (!IS_TIKTOK || !text || text.length < 100 || !text.includes('tiktokcdn')) return;
    // Scan item objects for `"id":"<17-20 digits>"` paired with `originCover` / `cover`.
    const idRe = /"id"\s*:\s*"(\d{17,20})"/g;
    let m;
    while ((m = idRe.exec(text)) !== null) {
      const vid = m[1];
      const slice = text.slice(m.index, m.index + 8000);
      const cov = slice.match(/"originCover"\s*:\s*"([^"]+)"/)
        || slice.match(/"cover"\s*:\s*"([^"]+)"/)
        || slice.match(/"dynamicCover"\s*:\s*"([^"]+)"/);
      if (!cov || !cov[1] || cov[1].length > 2500) continue;
      const u = normalizeUrl(unescapeFbUrl(cov[1]));
      if (!u || u.includes('avt-')) continue;
      if (ttThumbsById.size > 300) {
        const oldest = ttThumbsById.keys().next().value;
        if (oldest) ttThumbsById.delete(oldest);
      }
      ttThumbsById.set(vid, u);
    }
  }

  if (IS_TIKTOK) {
    window.addEventListener('__sdm_query_tt_thumb', () => {
      try {
        const root = document.documentElement;
        if (!root || !root.dataset) return;
        const vid = String(root.dataset.sdmTtVid || '').trim();
        delete root.dataset.sdmTtThumbUrl;
        if (!vid) return;
        let thumb = ttThumbsById.get(vid) || '';
        if (!thumb) {
          for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
            const sc = document.getElementById(id);
            if (sc && sc.textContent && sc.textContent.includes(vid)) {
              inspectTikTokApiJson(sc.textContent);
              thumb = ttThumbsById.get(vid) || '';
              if (thumb) break;
            }
          }
        }
        if (thumb) root.dataset.sdmTtThumbUrl = thumb;
      } catch (_) { /* ignore */ }
    });
  }

  function inspectText(url, text) {
    if (!url || !text || typeof text !== 'string') return;
    const head = text.slice(0, 1024).trimStart();
    if (head.startsWith('#EXTM3U')) {
      reportStream(url, 'HLS', text.includes('#EXT-X-STREAM-INF'));
    } else if (/^<\?xml[\s\S]{0,200}<MPD\b/i.test(head) || /^<MPD\b/i.test(head)) {
      reportStream(url, 'DASH', true);
    }
  }

  function patchHls(HlsCtor) {
    if (!HlsCtor || typeof HlsCtor !== 'function') return;
    try {
      if (HlsCtor.prototype && !HlsCtor.prototype.__sdmPatched && typeof HlsCtor.prototype.loadSource === 'function') {
        const origLoadSource = HlsCtor.prototype.loadSource;
        HlsCtor.prototype.__sdmPatched = true;
        HlsCtor.prototype.loadSource = function (src) {
          try {
            const u = normalizeUrl(typeof src === 'string' ? src : '');
            if (u) reportStream(u, 'HLS', true);
          } catch (_) { /* ignore */ }
          return origLoadSource.apply(this, arguments);
        };
      }
      const Loader = HlsCtor.DefaultConfig && HlsCtor.DefaultConfig.loader;
      if (Loader && Loader.prototype && !Loader.prototype.__sdmPatched && typeof Loader.prototype.load === 'function') {
        const origLoad = Loader.prototype.load;
        Loader.prototype.__sdmPatched = true;
        Loader.prototype.load = function (context) {
          try {
            if (context && context.url && context.type === 'manifest') {
              const u = normalizeUrl(String(context.url));
              if (u) reportStream(u, 'HLS', true);
            }
          } catch (_) { /* ignore */ }
          return origLoad.apply(this, arguments);
        };
      }
    } catch (_) { /* ignore */ }
  }

  try {
    if (window.Hls) {
      patchHls(window.Hls);
    } else {
      let currentHls = undefined;
      Object.defineProperty(window, 'Hls', {
        configurable: true,
        enumerable: true,
        get() { return currentHls; },
        set(v) {
          currentHls = v;
          patchHls(v);
        },
      });
    }
  } catch (_) { /* ignore */ }

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const reqUrl = normalizeUrl(typeof input === 'string' ? input : (input && input.url));
      const promise = origFetch.apply(this, arguments);
      if (reqUrl && !SKIP_URL_RE.test(reqUrl)) {
        promise.then((resp) => {
          try {
            if (!resp || !resp.ok || resp.type === 'opaque') return;
            const finalUrl = normalizeUrl(resp.url) || reqUrl;
            if (SKIP_URL_RE.test(finalUrl)) return;
            const ct = (resp.headers && resp.headers.get('content-type')) || '';
            const isFbGraphql = IS_FACEBOOK && finalUrl.includes('/api/graphql');
            const isIgApi = IS_INSTAGRAM && /(?:\/api\/v1\/feed\/reels_|\/graphql\/query|\/api\/graphql)/i.test(finalUrl);
            const isTtApi = IS_TIKTOK && /\/api\/(?:recommend|post|item|related|search|creator)\//i.test(finalUrl);
            if (!isFbGraphql && !isIgApi && !isTtApi && ct && SKIP_CT_RE.test(ct)) return;
            const cl = parseInt((resp.headers && resp.headers.get('content-length')) || '0', 10);
            if (!isFbGraphql && !isIgApi && !isTtApi && cl > 512 * 1024) return;
            if ((isFbGraphql || isIgApi || isTtApi) && cl > 4 * 1024 * 1024) return;
            resp.clone().text().then((txt) => {
              if (isFbGraphql) inspectFacebookGraphql(txt);
              else if (isIgApi) inspectInstagramApiJson(txt);
              else if (isTtApi) inspectTikTokApiJson(txt);
              else inspectText(finalUrl, txt);
            }).catch(() => {});
          } catch (_) { /* ignore */ }
        }).catch(() => {});
      }
      return promise;
    };
  }

  // Attach the passive load listener inside open() rather than wrapping send(),
  // so Chrome never attributes third-party page/extension xhr.send() errors to sniffer.js.
  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const onXhrLoad = function () {
      try {
        const reqUrl = this.__sdmUrl || '';
        if (!reqUrl || this.status < 200 || this.status >= 400) return;
        const rt = this.responseType || '';
        const ct = this.getResponseHeader('content-type') || '';
        const finalUrl = normalizeUrl(this.responseURL) || reqUrl;
        if (SKIP_URL_RE.test(finalUrl)) return;
        const isFbGraphql = IS_FACEBOOK && finalUrl.includes('/api/graphql');
        const isIgApi = IS_INSTAGRAM && /(?:\/api\/v1\/feed\/reels_|\/graphql\/query|\/api\/graphql)/i.test(finalUrl);
        const isTtApi = IS_TIKTOK && /\/api\/(?:recommend|post|item|related|search|creator)\//i.test(finalUrl);
        if (!isFbGraphql && !isIgApi && !isTtApi && ct && SKIP_CT_RE.test(ct)) return;
        if (rt === '' || rt === 'text') {
          const txt = this.responseText;
          if (isFbGraphql) {
            if (txt && txt.length <= 4 * 1024 * 1024) inspectFacebookGraphql(txt);
          } else if (isIgApi) {
            if (txt && txt.length <= 4 * 1024 * 1024) inspectInstagramApiJson(txt);
          } else if (isTtApi) {
            if (txt && txt.length <= 4 * 1024 * 1024) inspectTikTokApiJson(txt);
          } else if (txt && txt.length <= 512 * 1024) {
            inspectText(finalUrl, txt);
          }
        } else if (!isFbGraphql && rt === 'arraybuffer' && this.response && this.response.byteLength > 0 && this.response.byteLength <= 512 * 1024) {
          const headBytes = new Uint8Array(this.response, 0, Math.min(2048, this.response.byteLength));
          const txt = new TextDecoder('utf-8', { fatal: false }).decode(headBytes);
          if (txt.includes('#EXTM3U') || /<MPD\b/i.test(txt)) {
            const full = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(this.response));
            inspectText(finalUrl, full);
          }
        }
      } catch (_) { /* ignore */ }
    };
    XMLHttpRequest.prototype.open = function (_method, url) {
      try {
        const reqUrl = normalizeUrl(String(url || ''));
        this.__sdmUrl = (reqUrl && !SKIP_URL_RE.test(reqUrl)) ? reqUrl : '';
        if (this.__sdmUrl && !this.__sdmListening) {
          this.__sdmListening = true;
          this.addEventListener('load', onXhrLoad);
        }
      } catch (_) {
        this.__sdmUrl = '';
      }
      return origOpen.apply(this, arguments);
    };
  }
})();
