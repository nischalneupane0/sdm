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
  const fbGraphqlPayloads = [];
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

  function inspectFacebookGraphql(text) {
    if (!IS_FACEBOOK || !text || !text.includes('fbcdn.net')) return;
    const hasVideoField = FB_URL_KEYS.some((k) => text.includes(k));
    if (!hasVideoField) return;
    // Retain recent GraphQL video payloads in memory so SPA navigation across
    // pre-fetched Facebook Stories (#1 -> #9) never loses the story's MP4 URL.
    fbGraphqlPayloads.unshift(text);
    if (fbGraphqlPayloads.length > 12) fbGraphqlPayloads.pop();

    const found = extractFbUrlsFromSlice(text, 0, Math.min(text.length, 400000));
    found.sort((a, b) => Number(b.isHd) - Number(a.isHd));
    for (const item of found.slice(0, 4)) {
      reportStream(item.url, 'MP4', false, { isProgressive: true, isHd: item.isHd });
    }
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
        const sources = fbGraphqlPayloads.slice();
        for (const sc of document.querySelectorAll('script[type="application/json"], script:not([src])')) {
          const t = sc.textContent || '';
          if (t.length >= 100 && t.includes('fbcdn.net')) sources.push(t);
        }
        // First pass: look near an exact story ID hint (base64 ID or decoded numeric ID).
        for (const hint of hints) {
          for (const txt of sources) {
            let searchFrom = 0;
            while (searchFrom < txt.length) {
              const hit = txt.indexOf(hint, searchFrom);
              if (hit === -1) break;
              searchFrom = hit + hint.length;
              const start = Math.max(0, hit - 4000);
              const found = extractFbUrlsFromSlice(txt, start, 24000);
              if (found.length > 0) {
                found.sort((a, b) => Number(b.isHd) - Number(a.isHd));
                root.dataset.sdmFbUrl = found[0].url;
                return;
              }
            }
          }
        }
        // Second pass: check the most recent fbcdn.net video resource loaded in Performance API.
        if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
          const entries = performance.getEntriesByType('resource') || [];
          for (let i = entries.length - 1; i >= 0; i--) {
            const name = entries[i] && entries[i].name;
            if (!name || !name.includes('fbcdn.net')) continue;
            if (!/\.mp4(?:[?#]|$)/i.test(name) && !name.includes('/o1/v/')) continue;
            try {
              const u = new URL(name);
              const efg = u.searchParams.get('efg') || '';
              if (efg) {
                const dec = atob(efg.replace(/-/g, '+').replace(/_/g, '/'));
                let tag = '';
                try {
                  const parsed = JSON.parse(dec);
                  if (parsed && typeof parsed.vencode_tag === 'string') tag = parsed.vencode_tag;
                } catch (_) {
                  tag = dec.replace(/"video_id"\s*:\s*\d+/gi, '');
                }
                if (!tag) tag = dec.replace(/"video_id"\s*:\s*\d+/gi, '');
                if (/(?:audio|heaac|aac|opus)/i.test(tag) && !/(?:h264|avc1|vp9|av01|hevc|hvc1|progressive)/i.test(tag)) continue;
              }
              u.searchParams.delete('bytestart');
              u.searchParams.delete('byteend');
              root.dataset.sdmFbUrl = u.href;
              return;
            } catch (_) { /* ignore */ }
          }
        }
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
            if (!isFbGraphql && ct && SKIP_CT_RE.test(ct)) return;
            const cl = parseInt((resp.headers && resp.headers.get('content-length')) || '0', 10);
            if (!isFbGraphql && cl > 512 * 1024) return;
            if (isFbGraphql && cl > 4 * 1024 * 1024) return;
            resp.clone().text().then((txt) => {
              if (isFbGraphql) inspectFacebookGraphql(txt);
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
        if (!isFbGraphql && ct && SKIP_CT_RE.test(ct)) return;
        if (rt === '' || rt === 'text') {
          const txt = this.responseText;
          if (isFbGraphql) {
            if (txt && txt.length <= 4 * 1024 * 1024) inspectFacebookGraphql(txt);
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
