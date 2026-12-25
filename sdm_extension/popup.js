(async function () {
  const V = SdmCommon;
  const $ = (id) => document.getElementById(id);

  const s = await V.getSettings();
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

  function loadMedia() {
    const api = typeof chrome !== 'undefined' ? chrome : null;
    if (!api || !api.tabs || !api.tabs.query || !api.runtime) return;
    api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== 'number') return;
      const pageUrl = tab.url || '';
      const pageTitle = (tab.title || '').trim();
      api.runtime.sendMessage({ type: 'sdm-get-media', tabId: tab.id }, (resp) => {
        void (api.runtime && api.runtime.lastError);
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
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
        const isGenericLabel = (s) => {
          const t = String(s || '').trim().toLowerCase();
          if (!t) return true;
          const base = t.replace(/\s*\([^)]*\)\s*$/, '').replace(/\.(m3u8|mpd|mp4|webm|mkv|mov)$/i, '').trim();
          return /^(master|index|playlist|manifest|chunklist|prog_index|video|stream|media|hls stream|dash stream)$/.test(base)
            || (/^[a-f0-9_-]{16,}$/.test(base));
        };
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
            const ref = item.initiator || pageUrl;
            V.captureLink(item.url, ref, { openDialog: Boolean(item.isStream), pageTitle, incognito: Boolean(tab.incognito) })
              .then((ok) => {
                btn.textContent = ok ? 'Sent!' : 'Failed';
                if (ok) setTimeout(() => window.close(), 350);
              })
              .catch(() => {
                btn.textContent = 'Failed';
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
