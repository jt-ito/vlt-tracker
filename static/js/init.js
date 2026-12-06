  // ── Session Keep-Alive & Expiry Handling ──
  let _heartbeatTimer = null;
  function startSessionHeartbeat() {
    if (_heartbeatTimer) return;

    async function pingSession() {
      try {
        const res = await fetch('/api/auth/status', { cache: 'no-store' });
        if (res.ok) {
          const d = await res.json();
          if (!d.authenticated) {
            handleSessionExpired();
          }
        } else if (res.status === 401) {
          handleSessionExpired();
        }
      } catch (_) {}
    }

    // Ping every 5 minutes — resets the rolling session window while the user has the app open
    _heartbeatTimer = setInterval(pingSession, 5 * 60 * 1000);

    // Check immediately if returning to tab after being away
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        pingSession();
      }
    });

    // Also ping on user interaction if more than 5 minutes since last activity
    let lastUserPing = Date.now();
    ['click', 'keydown'].forEach(evt => {
      window.addEventListener(evt, () => {
        if (Date.now() - lastUserPing > 5 * 60 * 1000) {
          lastUserPing = Date.now();
          pingSession();
        }
      }, { passive: true });
    });
  }

  function handleSessionExpired() {
    let banner = document.getElementById('sessionExpiredBanner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'sessionExpiredBanner';
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#dc2626;color:#ffffff;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;box-shadow:0 4px 12px rgba(0,0,0,0.35);font-size:14px;font-weight:500;';
      banner.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;">
          <span style="font-size:18px;">${svgIcon('triangle-alert')}</span>
          <span>Your session has expired. Please log in again to continue saving changes.</span>
        </div>
        <button style="background:#ffffff;color:#dc2626;border:none;padding:6px 16px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px;transition:opacity 0.2s;" onmouseover="this.style.opacity='0.9'" onmouseout="this.style.opacity='1'" onclick="window.location.href='/login'">Log In</button>
      `;
      document.body.appendChild(banner);
    }
  }

  // ── Init ──
  async function init() {
    try {
      const r = await fetch('/api/auth/status');
      if (!r.ok) throw new Error();
      const d = await r.json();
      if (!d.authenticated) { window.location.replace('/login'); return; }

      currentUser.id       = d.userId;
      currentUser.username = d.username;
      currentUser.isAdmin  = d.isAdmin;
      startSessionHeartbeat();

      // One-time migration: if old un-namespaced keys exist and namespaced ones don't,
      // move the data over so existing users keep their library after the update.
      for (const key of ['mangaEntries', 'mangaSettings']) {
        const ns = storeKey(key);
        if (!localStorage.getItem(ns) && localStorage.getItem(key)) {
          localStorage.setItem(ns, localStorage.getItem(key));
          localStorage.removeItem(key);
        }
      }

      // Check local storage
      let localEntries = null;
      let localSettings = null;
      try {
        const raw = localStorage.getItem(storeKey('mangaEntries'));
        if (raw) localEntries = JSON.parse(raw);
      } catch (_) {}
      try {
        const raw = localStorage.getItem(storeKey('mangaSettings'));
        if (raw) localSettings = JSON.parse(raw);
      } catch (_) {}
      const localView = localStorage.getItem(storeKey('mangaView')) || null;

      // Merge the server's library into what this browser cached (see sync.js)
      loadSyncState();
      entries = (localEntries || []).map(sanitizeEntry).filter(Boolean);
      let serverData = null;
      try {
        const sr = await fetch('/api/data');
        if (sr.ok) serverData = await sr.json();
      } catch (_) {}

      if (serverData) {
        mergeServerData(serverData);
        if (serverData.settings && Object.keys(serverData.settings).length > 0) {
          settings = { ...DEFAULT_SETTINGS, ...serverData.settings };
          localStorage.setItem(storeKey('mangaSettings'), JSON.stringify(settings));
        } else {
          settings = { ...DEFAULT_SETTINGS, ...(localSettings || {}) };
          if (localSettings) scheduleSyncToServer({ settings }); // settings only this browser has
        }
        if (serverData.view) {
          currentView = serverData.view;
          localStorage.setItem(storeKey('mangaView'), currentView);
        } else if (localView) {
          currentView = localView;
          scheduleSyncToServer({ view: currentView });
        }
        // entries only this browser has (or deletes made offline) go up now
        const pending = diffEntries();
        if (pending.upserts.length || pending.deletes.length) scheduleSyncToServer();
      } else {
        // server unreachable: work from the cache, changes are sent once it is back
        settings = { ...DEFAULT_SETTINGS, ...(localSettings || {}) };
        if (localView) currentView = localView;
      }

      applyTheme();

      // Restore saved view preference (defaults to 'grid' if never changed)
      if (['list', 'compact', 'grid', 'links'].includes(currentView)) {
        document.querySelectorAll('.view-toggles .btn-icon').forEach(b => {
          b.classList.toggle('active', !!b.getAttribute('onclick')?.includes(`'${currentView}'`));
        });
      }

      await loadImageCacheFromDB();

      // Show logged-in username in header
      const unEl = document.getElementById('headerUsername');
      if (unEl) unEl.textContent = d.username;

      // Reveal admin-only UI
      if (d.isAdmin) {
        document.querySelectorAll('.admin-only').forEach(el => el.classList.remove('hidden'));
      }
    } catch {}

    renderEntries();
    updateCacheInfo();
    maybeAutoCheck();
  }
  // Record where each mousedown starts so backdrop click handlers can tell
  // whether the click was a genuine outside-click or the end of a text-selection drag.
  document.addEventListener('mousedown', e => { _backdropMousedownTarget = e.target; });
  document.getElementById('batchUrls').addEventListener('paste', function(e) {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    const textToInsert = text.endsWith('\n') ? text : text + '\n';
    if (!document.execCommand('insertText', false, textToInsert)) {
      const start = this.selectionStart;
      const end = this.selectionEnd;
      this.value = this.value.substring(0, start) + textToInsert + this.value.substring(end);
      this.selectionStart = this.selectionEnd = start + textToInsert.length;
    }
  });
  init();
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
