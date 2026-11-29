  // ── Server Sync ──
  // Entries sync one by one. The browser remembers, per entry id, a hash of the version the
  // server last confirmed plus that version's updatedAt (`syncSnapshot`). Anything that differs
  // from it is a local change and is sent as a small PATCH; ids that disappeared are deletes.
  // The server rejects a change whose base version is stale, so two devices can't silently
  // overwrite each other, and a poll of /api/data/version pulls in what other devices changed.
  let _syncTimer = null;
  let _pendingSettings = null; // { settings?, view? } waiting for the next PUT /api/data
  let _entriesDirty = false;
  let _pushing = false;
  let _pulling = false;
  let serverRev = 0; // library revision this tab has merged
  let syncSnapshot = new Map(); // id -> { h: hash of the synced entry, u: its updatedAt }

  function hashEntry(e) {
    const s = JSON.stringify(e);
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + '.' + s.length.toString(36);
  }

  function loadSyncState() {
    try {
      const raw = JSON.parse(localStorage.getItem(storeKey('mangaSync')) || 'null');
      syncSnapshot = new Map(Object.entries(raw?.items || {}).map(([id, [h, u]]) => [id, { h, u }]));
    } catch (_) { syncSnapshot = new Map(); }
  }

  function persistSyncState() {
    try {
      localStorage.setItem(storeKey('mangaSync'), JSON.stringify({ items: Object.fromEntries([...syncSnapshot].map(([id, v]) => [id, [v.h, v.u]])) }));
    } catch (_) {}
  }

  function persistEntries() {
    try { localStorage.setItem(storeKey('mangaEntries'), JSON.stringify(entries)); } catch (_) {}
  }

  function diffEntries() {
    const upserts = [];
    const seen = new Set();
    for (const e of entries) {
      seen.add(e.id);
      const snap = syncSnapshot.get(e.id);
      if (!snap || snap.h !== hashEntry(e)) upserts.push(e);
    }
    const deletes = [...syncSnapshot.keys()].filter(id => !seen.has(id));
    return { upserts, deletes };
  }

  // Called for settings / view changes. Entry changes go through save().
  function scheduleSyncToServer(payload = {}) {
    const { entries: _ignored, ...rest } = payload;
    if (Object.keys(rest).length) _pendingSettings = { ...(_pendingSettings || {}), ...rest };
    if (_syncTimer) clearTimeout(_syncTimer);
    _syncTimer = setTimeout(flushSyncToServer, 400);
  }

  // After our own write the server's rev is ours + 1 only if nobody else wrote in between.
  function acceptRev(rev) {
    if (typeof rev !== 'number') return;
    if (rev === serverRev + 1) serverRev = rev;
    else if (rev > serverRev) setTimeout(() => pullFromServer(), 0); // another device wrote too
  }

  async function pushEntries() {
    if (_pushing) { _entriesDirty = true; return; }
    const { upserts, deletes } = diffEntries();
    if (!upserts.length && !deletes.length) return;
    _pushing = true;
    try {
      const stamp = Date.now();
      const sent = new Map();
      const payload = upserts.map(e => {
        e.updatedAt = stamp;
        sent.set(e.id, hashEntry(e));
        return { ...e, baseUpdatedAt: syncSnapshot.get(e.id)?.u || 0 };
      });
      persistEntries();
      const res = await fetch('/api/entries', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upserts: payload, deletes }),
        keepalive: JSON.stringify(payload).length < 60000,
      });
      if (res.status === 401) { handleSessionExpired(); return; }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const r = await res.json();

      const byId = new Map(entries.map((e, i) => [e.id, i]));
      for (const raw of r.applied || []) {
        const canon = sanitizeEntry(raw);
        if (!canon) continue;
        const i = byId.get(canon.id);
        // keep the live object if the user edited it while the request was in flight
        if (i !== undefined && hashEntry(entries[i]) === sent.get(canon.id)) entries[i] = canon;
        syncSnapshot.set(canon.id, { h: hashEntry(canon), u: canon.updatedAt || 0 });
      }
      for (const id of deletes) syncSnapshot.delete(id);

      const lost = [];
      for (const c of r.conflicts || []) {
        const i = entries.findIndex(e => e.id === c.id);
        const server = c.server ? sanitizeEntry(c.server) : null;
        if (i >= 0) lost.push(entries[i].title);
        if (server) {
          if (i >= 0) entries[i] = server; else entries.push(server);
          syncSnapshot.set(server.id, { h: hashEntry(server), u: server.updatedAt || 0 });
        } else {
          if (i >= 0) entries.splice(i, 1);
          syncSnapshot.delete(c.id);
        }
      }
      persistEntries();
      persistSyncState();
      acceptRev(r.rev);
      if (lost.length) {
        renderEntries();
        showNotice(`${lost.length} change${lost.length === 1 ? ' was' : 's were'} not saved because ${lost.length === 1 ? 'that entry was' : 'those entries were'} changed on another device first (the other version was kept): ${lost.slice(0, 3).join(', ')}${lost.length > 3 ? '…' : ''}`, { ms: 12000 });
      }
    } catch (_) {
      setTimeout(() => { if (diffEntries().upserts.length || diffEntries().deletes.length) scheduleSyncToServer(); }, 8000);
    } finally {
      _pushing = false;
      if (_entriesDirty) { _entriesDirty = false; scheduleSyncToServer(); }
    }
  }

  async function flushSyncToServer() {
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
    if (!currentUser.id) return;
    await pushEntries();
    if (_pendingSettings) {
      const body = _pendingSettings;
      _pendingSettings = null;
      try {
        const res = await fetch('/api/data', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true });
        if (res.status === 401) { handleSessionExpired(); _pendingSettings = { ...body, ...(_pendingSettings || {}) }; }
        else if (res.ok) acceptRev((await res.json().catch(() => ({}))).rev);
      } catch (_) {
        _pendingSettings = { ...body, ...(_pendingSettings || {}) }; // network error: try again later
      }
    }
  }

  // Merge what the server has with what this browser has. Server wins when both changed the same entry.
  function mergeServerData(d) {
    const server = (d.entries || []).map(sanitizeEntry).filter(Boolean);
    const tomb = new Set((d.tombstones || []).map(t => t.id));
    const local = new Map(entries.map(e => [e.id, e]));
    const serverIds = new Set(server.map(e => e.id));
    const next = [];
    const overridden = []; // local edits dropped in favour of the server's version
    let changed = false;

    for (const s of server) {
      const l = local.get(s.id);
      const snap = syncSnapshot.get(s.id);
      const sh = hashEntry(s);
      const sync = { h: sh, u: s.updatedAt || 0 };
      if (!l) {
        if (snap) continue; // deleted here, the delete is still waiting to be sent
        next.push(s); syncSnapshot.set(s.id, sync); changed = true;
      } else if (hashEntry(l) === sh) {
        next.push(l); syncSnapshot.set(s.id, sync);
      } else if (snap && snap.h === hashEntry(l)) {
        next.push(s); syncSnapshot.set(s.id, sync); changed = true; // clean here, newer there
      } else if (snap && snap.u === (s.updatedAt || 0)) {
        next.push(l); // changed here only: stays dirty and gets pushed
      } else if (!snap && (l.updatedAt || 0) > (s.updatedAt || 0)) {
        next.push(l); syncSnapshot.set(s.id, { h: sh, u: s.updatedAt || 0 }); // newer here, no history: push it
      } else {
        if (snap) overridden.push(l.title);
        next.push(s); syncSnapshot.set(s.id, sync); changed = true;
      }
    }
    for (const l of entries) {
      if (serverIds.has(l.id)) continue;
      const snap = syncSnapshot.get(l.id);
      if (tomb.has(l.id)) {
        if (snap && snap.h !== hashEntry(l)) overridden.push(l.title);
        syncSnapshot.delete(l.id); changed = true; // deleted on another device
      } else {
        if (snap) syncSnapshot.delete(l.id); // the server lost it (restored backup): send it again
        next.push(l);
      }
    }
    entries = next;
    serverRev = d.rev || 0;
    persistEntries();
    persistSyncState();
    if (overridden.length) {
      showNotice(`${overridden.length} unsaved change${overridden.length === 1 ? ' was' : 's were'} replaced by a newer version from another device: ${overridden.slice(0, 3).join(', ')}${overridden.length > 3 ? '…' : ''}`, { ms: 12000 });
    }
    return changed;
  }

  async function pullFromServer() {
    if (_pulling || _pushing || !currentUser.id) return;
    _pulling = true;
    try {
      const res = await fetch('/api/data');
      if (res.status === 401) { handleSessionExpired(); return; }
      if (!res.ok) return;
      const d = await res.json();
      if (mergeServerData(d)) renderEntries();
      const { upserts, deletes } = diffEntries();
      if (upserts.length || deletes.length) scheduleSyncToServer();
    } catch (_) {
    } finally {
      _pulling = false;
    }
  }

  // Cheap poll: only the revision number travels unless something changed.
  async function checkRemote() {
    if (document.hidden || !currentUser.id || _pushing || _syncTimer) return;
    try {
      const { upserts, deletes } = diffEntries();
      if (upserts.length || deletes.length) { await flushSyncToServer(); return; } // retry unsent changes first
      const res = await fetch('/api/data/version', { cache: 'no-store' });
      if (res.status === 401) { handleSessionExpired(); return; }
      if (!res.ok) return;
      const { rev } = await res.json();
      if (rev !== serverRev) await pullFromServer();
    } catch (_) {}
  }
  setInterval(checkRemote, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkRemote(); });

  // Replace the library with whatever the server has now (after a restore point is applied).
  async function reloadLibraryFromServer() {
    const res = await fetch('/api/data');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    entries = (d.entries || []).map(sanitizeEntry).filter(Boolean);
    syncSnapshot = new Map(entries.map(e => [e.id, { h: hashEntry(e), u: e.updatedAt || 0 }]));
    serverRev = d.rev || 0;
    persistEntries();
    persistSyncState();
    renderEntries();
  }

  window.addEventListener('beforeunload', () => {
    if (!currentUser.id) return;
    const { upserts, deletes } = diffEntries();
    if (upserts.length || deletes.length) {
      try {
        const stamp = Date.now();
        const payload = upserts.map(e => { e.updatedAt = stamp; return { ...e, baseUpdatedAt: syncSnapshot.get(e.id)?.u || 0 }; });
        persistEntries();
        fetch('/api/entries', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upserts: payload, deletes }), keepalive: true });
      } catch (_) {}
    }
    if (_pendingSettings) {
      try { fetch('/api/data', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(_pendingSettings), keepalive: true }); } catch (_) {}
    }
  });

  // ── Persistence ──
  function save() {
    persistEntries();
    scheduleSyncToServer();
  }

  // ── Filters / Sort ──
  function setFilter(filter, btn) {
    currentFilter = filter;
    document.querySelectorAll('.filter-btn[data-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderEntries();
  }

  function setSort(sort, btn) {
    currentSort = sort;
    document.querySelectorAll('.sidebar-section:nth-child(2) .filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderEntries();
  }

  function setView(view, btn) {
    currentView = view;
    localStorage.setItem(storeKey('mangaView'), view);
    scheduleSyncToServer({ view });
    document.querySelectorAll('.view-toggles .btn-icon').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderEntries();
  }
