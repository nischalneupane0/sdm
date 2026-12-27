(async function () {
  const V = SdmCommon;
  const $ = (id) => document.getElementById(id);

  function applyTheme(mode) {
    const root = document.documentElement;
    if (mode === 1) root.setAttribute('data-theme', 'light');
    else if (mode === 2) root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');
  }

  const s = await V.getSettings();
  applyTheme(s.theme);
  $('enabled').checked = !!s.enabled;
  $('min').value = s.minSizeMB || 0;
  $('enabled').addEventListener('change', () => V.setSettings({ enabled: $('enabled').checked }));
  $('min').addEventListener('change', () => V.setSettings({ minSizeMB: Math.max(0, Number($('min').value) || 0) }));

  async function check(showBox) {
    const pill = $('conn-pill');
    const box = $('status');
    pill.className = 'conn-pill';
    pill.textContent = 'Checking';
    if (showBox) {
      box.style.display = 'block';
      box.className = 'status';
      box.textContent = 'Checking connection…';
    }
    const r = await V.ping();
    if (r.ok) {
      if (typeof r.theme === 'number') applyTheme(r.theme);
      pill.className = 'conn-pill ok';
      pill.textContent = r.version ? 'v' + r.version.replace(/^v/i, '') : 'Online';
      if (showBox) {
        box.className = 'status ok';
        box.textContent = 'Connected to SDM' + (r.version ? ' ' + r.version : '') + '.';
      } else {
        box.style.display = 'none';
      }
    } else {
      pill.className = 'conn-pill bad';
      pill.textContent = 'Offline';
      box.style.display = 'block';
      box.className = 'status bad';
      box.textContent = 'Can’t reach SDM: ' + r.error + ' — open SDM → Browser Extension → Link Browsers, or install ';
      const link = document.createElement('a');
      link.href = 'https://github.com/rohityadav-sas/sdm#readme';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'SDM Desktop';
      box.appendChild(link);
      box.appendChild(document.createTextNode('.'));
    }
  }
  $('test').addEventListener('click', () => check(true));
  check(false);

  function fmtBytes(n) {
    if (!n || n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i];
  }

  function isGenericLabel(label) {
    const t = String(label || '').trim();
    if (!t) return true;
    const base = t.replace(/\.(?:m3u8|mpd|mp4|m4v|webm|mkv|mov|flv)$/i, '').toLowerCase();
    return /^(?:master|index|playlist|manifest|chunklist|prog_index|video|stream|media|untitled|videoplayback)$/.test(base)
      || /^[a-f0-9_-]{16,}$/.test(base);
  }

  function loadMedia() {
    const api = typeof chrome !== 'undefined' ? chrome : null;
    if (!api || !api.tabs || !api.tabs.query || !api.runtime) return;
    api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== 'number') return;
      const pageUrl = tab.url || '';
      const pageTitle = V.cleanTitleHint(tab.title || '', pageUrl);
      api.runtime.sendMessage({ type: 'sdm-get-media', tabId: tab.id }, (resp) => {
        void (api.runtime && api.runtime.lastError);
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
        const subtitles = (resp && Array.isArray(resp.subtitles)) ? resp.subtitles : undefined;
        const list = $('media-list');
        const empty = $('media-empty');
        const countEl = $('media-count');
        list.textContent = '';
        countEl.textContent = items.length > 0 ? String(items.length) : '';
        if (items.length === 0) {
          empty.style.display = 'block';
          return;
        }
        empty.style.display = 'none';
        for (const item of items) {
          const row = document.createElement('div');
          row.className = 'media-item';

          const badge = document.createElement('span');
          badge.className = 'kind-badge';
          badge.textContent = item.kind || 'MEDIA';

          const meta = document.createElement('div');
          meta.className = 'media-meta';

          const label = document.createElement('div');
          label.className = 'media-label';
          const displayName = !isGenericLabel(item.label)
            ? item.label
            : (pageTitle || 'Untitled');
          label.textContent = displayName;
          label.title = item.url;

          const sub = document.createElement('div');
          sub.className = 'media-sub';
          const parts = [];
          const sz = fmtBytes(item.size);
          if (sz) parts.push(sz);
          if (item.host) parts.push(item.host);
          sub.textContent = parts.join(' · ') || 'Stream';

          meta.appendChild(label);
          meta.appendChild(sub);

          const btn = document.createElement('button');
          btn.className = 'media-dl';
          btn.textContent = 'Download';
          btn.addEventListener('click', () => {
            btn.disabled = true;
            btn.textContent = 'Sending…';
            const ref = item.referer || item.documentUrl || pageUrl;
            const titleHint = V.cleanTitleHint(displayName) || pageTitle;
            V.openInSdm(item.url, {
              incognito: Boolean(tab.incognito),
              referrer: ref,
              origin: item.origin || '',
              cookieUrl: item.referer || item.documentUrl || '',
              filename: titleHint,
              pageThumbnail: item.thumbnail || '',
              media: true,
              subtitles,
            })
              .then((ok) => {
                if (ok) {
                  window.close();
                  return;
                }
                btn.textContent = 'Failed';
                btn.disabled = false;
              })
              .catch(() => {
                btn.textContent = 'Failed';
                btn.disabled = false;
              });
          });

          row.appendChild(badge);
          row.appendChild(meta);
          row.appendChild(btn);
          list.appendChild(row);
        }
      });
    });
  }
  loadMedia();
})();
