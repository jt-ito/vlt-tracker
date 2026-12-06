  // ── State ──
  let entries = [];
  let _backdropMousedownTarget = null; // tracks mousedown origin to prevent drag-to-select closing modals
  let currentFilter = 'all';
  let onlyNoCover = false; // "Show only: No cover" toggle
  let onlyNew = false; // "Show only: New chapters" toggle
  let currentList = ''; // active collection filter ('' = all)
  let currentSort = 'title';
  let currentView = 'grid';
  let editingId = null;
  let progressType = 'chapters'; // 'chapters' | 'volumes' | 'pages'
  let dupeConfirmed = false;
  let cfPanelUrl = '';

  // ── Current user (populated in init()) ──
  const currentUser = { id: null, username: null, isAdmin: false };

  // ── Alt titles being edited in the modal ──
  let altTitlesState = [];

  // Return a localStorage key namespaced to the current user so each account
  // gets its own isolated data.  Falls back to the bare key before init() runs.
  function storeKey(name) {
    return currentUser.id ? `u${currentUser.id}:${name}` : name;
  }

  // ── Settings ──
  const DEFAULT_SETTINGS = { lang: 'en', cacheImages: true, showLinks: true, lightTheme: false, keepScrapedImage: false, autoCheckUpdates: true, lastUpdateCheck: 0 };
  let settings = { ...DEFAULT_SETTINGS };

  // ── Image Cache (IndexedDB) ────────────────────────────────────────
  // Blobs are stored in IndexedDB (no storage limit); object URLs are kept in
  // memory (imageCacheMap) for fast synchronous rendering. Keys are namespaced
  // per-user via storeKey() so multiple accounts on one browser stay separate.
  let _idb = null;
  const imageCacheMap = new Map(); // storeKey(entryId) → objectURL

  function _openIDB() {
    if (_idb) return Promise.resolve(_idb);
    return new Promise((res, rej) => {
      const req = indexedDB.open('manga-image-cache', 1);
      req.onupgradeneeded = e => e.target.result.createObjectStore('thumbs');
      req.onsuccess = e => { _idb = e.target.result; res(_idb); };
      req.onerror = e => rej(e.target.error);
    });
  }

  async function loadImageCacheFromDB() {
    try {
      const db = await _openIDB();
      const prefix = storeKey('');
      await new Promise((res, rej) => {
        const req = db.transaction('thumbs', 'readonly').objectStore('thumbs').openCursor();
        req.onsuccess = e => {
          const cur = e.target.result;
          if (!cur) return res();
          const key = String(cur.key);
          if (key.startsWith(prefix)) imageCacheMap.set(key, URL.createObjectURL(cur.value));
          cur.continue();
        };
        req.onerror = e => rej(e.target.error);
      });
      // One-time migration: pull any data URLs out of localStorage into IDB
      const lsKey = storeKey('mangaImageCache');
      const lsRaw = localStorage.getItem(lsKey);
      if (lsRaw) {
        try {
          const old = JSON.parse(lsRaw);
          for (const [id, dataUrl] of Object.entries(old)) {
            const key = storeKey(id);
            if (imageCacheMap.has(key)) continue; // IDB already has it
            const r = await fetch(dataUrl);
            const blob = await r.blob();
            await new Promise((res2, rej2) => {
              const tx = db.transaction('thumbs', 'readwrite');
              tx.objectStore('thumbs').put(blob, key);
              tx.oncomplete = () => { imageCacheMap.set(key, URL.createObjectURL(blob)); res2(); };
              tx.onerror = rej2;
            });
          }
        } catch(_) {}
        localStorage.removeItem(lsKey);
      }
    } catch(_) {}
  }

  async function cacheThumb(entryId, thumbUrl) {
    if (!thumbUrl) return false;
    try {
      let blob;
      const directUrl = thumbUrl.startsWith('/api/proxy-img?url=')
        ? decodeURIComponent(thumbUrl.slice(19))
        : thumbUrl;
      const isCrossOrigin = /^https?:\/\//i.test(directUrl) && !directUrl.startsWith(window.location.origin);
      // Direct fetch only for same-origin URLs; everything else goes through the image proxy
      if (!isCrossOrigin) {
        try {
          const r = await fetch(directUrl, { signal: AbortSignal.timeout(10000) });
          if (r.ok) blob = await r.blob();
        } catch (_) {}
      }
      // Route through server-side image proxy (handles CORS and referers for web/Docker mode)
      if (!blob) {
        try {
          const proxyUrl = thumbUrl.startsWith('/api/proxy-img')
            ? thumbUrl
            : '/api/proxy-img?url=' + encodeURIComponent(directUrl);
          const r = await fetch(proxyUrl,
            { signal: AbortSignal.timeout(15000) });
          if (r.ok) blob = await r.blob();
        } catch (_) {}
      }
      if (!blob) return false;
      const key = storeKey(entryId);
      const db = await _openIDB();
      await new Promise((res2, rej2) => {
        const tx = db.transaction('thumbs', 'readwrite');
        tx.objectStore('thumbs').put(blob, key);
        tx.oncomplete = res2; tx.onerror = e => rej2(e.target.error);
      });
      const old = imageCacheMap.get(key);
      if (old) URL.revokeObjectURL(old);
      imageCacheMap.set(key, URL.createObjectURL(blob));
      updateCacheInfo();
      renderEntries();
      return true;
    } catch(_) { return false; }
  }

  async function removeFromImageCache(entryId) {
    const key = storeKey(entryId);
    try {
      const db = await _openIDB();
      db.transaction('thumbs', 'readwrite').objectStore('thumbs').delete(key);
    } catch(_) {}
    const url = imageCacheMap.get(key);
    if (url) URL.revokeObjectURL(url);
    imageCacheMap.delete(key);
  }

  async function clearImageCache() {
    if (!await askConfirm('Clear all cached images? Thumbnails will reload from the internet when entries are displayed.', { title: 'Clear image cache', confirmLabel: 'Clear' })) return;
    try {
      const db = await _openIDB();
      const prefix = storeKey('');
      await new Promise((res, rej) => {
        const req = db.transaction('thumbs', 'readwrite').objectStore('thumbs').openCursor();
        req.onsuccess = e => {
          const cur = e.target.result;
          if (!cur) return res();
          if (String(cur.key).startsWith(prefix)) cur.delete();
          cur.continue();
        };
        req.onerror = e => rej(e.target.error);
      });
    } catch(_) {}
    const prefix = storeKey('');
    for (const [k, url] of imageCacheMap) {
      if (k.startsWith(prefix)) { URL.revokeObjectURL(url); imageCacheMap.delete(k); }
    }
    updateCacheInfo();
    renderEntries();
  }

  function updateCacheInfo() {
    const prefix = storeKey('');
    const count = [...imageCacheMap.keys()].filter(k => k.startsWith(prefix)).length;
    const el = document.getElementById('cacheInfoText');
    if (el) el.textContent = count === 0 ? 'No images cached' : `${count} image${count !== 1 ? 's' : ''} cached`;
  }

  let _backfillRunning = false;
  async function backfillImageCache() {
    if (_backfillRunning) return;
    _backfillRunning = true;
    const btn = document.getElementById('backfillCacheBtn');
    const uncached = entries.filter(e => e.thumb && !imageCacheMap.has(storeKey(e.id)));
    if (!uncached.length) {
      if (btn) { btn.textContent = 'All up to date'; setTimeout(() => { btn.textContent = 'Cache Missing'; _backfillRunning = false; }, 2000); }
      else _backfillRunning = false;
      return;
    }
    let done = 0;
    for (const entry of uncached) {
      if (btn) btn.textContent = `Caching ${done + 1} / ${uncached.length}…`;
      const ok = await cacheThumb(entry.id, entry.thumb);
      if (ok) done++;
      await new Promise(r => setTimeout(r, 350)); // throttle — ~3 req/s
    }
    _backfillRunning = false;
    if (btn) { btn.textContent = `Done — ${done} cached`; setTimeout(() => { btn.textContent = 'Cache Missing'; }, 2500); }
    updateCacheInfo();
  }

  function applyTheme() {
    if (settings.lightTheme) {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  function saveSettings() {
    settings.lang = document.getElementById('settingLang').value;
    settings.cacheImages = document.getElementById('settingCacheImages').checked;
    settings.showLinks = document.getElementById('settingShowLinks').checked;
    settings.middleClickLink = document.getElementById('settingMiddleClickLink').checked;
    settings.lightTheme = document.getElementById('settingLightTheme').checked;
    settings.keepScrapedImage = document.getElementById('settingKeepScrapedImage').checked;
    settings.autoCheckUpdates = document.getElementById('settingAutoCheck').checked;
    localStorage.setItem(storeKey('mangaSettings'), JSON.stringify(settings));
    scheduleSyncToServer({ settings });
    applyTheme();
    renderEntries();
  }
  function openSettings() {
    document.getElementById('settingLang').value = settings.lang;
    document.getElementById('settingCacheImages').checked = !!settings.cacheImages;
    document.getElementById('settingShowLinks').checked = settings.showLinks !== false;
    document.getElementById('settingMiddleClickLink').checked = !!settings.middleClickLink;
    document.getElementById('settingLightTheme').checked = !!settings.lightTheme;
    document.getElementById('settingKeepScrapedImage').checked = !!settings.keepScrapedImage;
    document.getElementById('settingAutoCheck').checked = settings.autoCheckUpdates !== false;
    updateCacheInfo();
    loadNhKeyField();
    if (currentUser.isAdmin) { loadAccountsList(); loadBackups(); }
    loadRestorePoints();
    document.getElementById('settingsBackdrop').classList.remove('hidden');
  }
  function closeSettings() {
    document.getElementById('settingsBackdrop').classList.add('hidden');
  }

  // Sidebar is an off-canvas drawer on phones (CSS only shows it as one below 768px).
  function toggleSidebar(force) {
    const was = document.body.classList.contains('sidebar-open');
    const open = typeof force === 'boolean' ? force : !was;
    document.body.classList.toggle('sidebar-open', open);
    const btn = document.querySelector('.menu-toggle');
    btn?.setAttribute('aria-expanded', String(open));
    if (!matchMedia('(max-width: 768px)').matches) return;
    if (open && !was) setTimeout(() => document.querySelector('aside .filter-btn')?.focus(), 60);
    else if (!open && was && document.querySelector('aside')?.contains(document.activeElement)) btn?.focus();
  }
  document.addEventListener('click', e => {
    if (e.target.closest('aside .filter-btn')) toggleSidebar(false); // picking a filter / sort closes the drawer
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') toggleSidebar(false); });

  async function doLogout() {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
    try { await caches.delete('vlt-shell-v1'); } catch {} // don't leave the app page cached for the next person
    window.location.replace('/login');
  }
