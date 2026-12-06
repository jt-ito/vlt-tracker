  // ── Notices, restore points and backups ──────────────────────────────────────
  // Bulk operations (imports, restoring a backup file, syncing every entry) take a restore
  // point first, so they can be undone from the notice that follows or from Settings.

  let _noticeTimer = null;

  function hideNotice() {
    document.getElementById('notice')?.classList.add('hidden');
  }

  // text is shown with textContent, so it may contain titles from imported files safely.
  function showNotice(text, { ms = 8000, action = null } = {}) {
    let el = document.getElementById('notice');
    if (!el) {
      el = document.createElement('div');
      el.id = 'notice';
      el.className = 'notice hidden';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = '';
    const span = document.createElement('span');
    span.className = 'notice-text';
    span.textContent = text;
    el.appendChild(span);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'notice-btn';
      b.textContent = action.label;
      b.onclick = async () => { hideNotice(); await action.fn(); };
      el.appendChild(b);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'notice-close';
    x.setAttribute('aria-label', 'Dismiss');
    x.innerHTML = svgIcon('x');
    x.onclick = hideNotice;
    el.appendChild(x);
    el.classList.remove('hidden');
    clearTimeout(_noticeTimer);
    if (ms) _noticeTimer = setTimeout(hideNotice, ms);
  }

  // Saves pending edits, then asks the server to snapshot the library. Returns the id, or null if that failed.
  async function takeRestorePoint(label) {
    try {
      await flushSyncToServer();
      const r = await fetch('/api/snapshots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
      if (r.status === 401) { handleSessionExpired(); return null; }
      return r.ok ? (await r.json()).id : null;
    } catch (_) {
      return null;
    }
  }

  async function undoToRestorePoint(id, doneText = 'Undone: your library is back to how it was.') {
    try {
      await flushSyncToServer(); // don't let an unsent edit land on top of the restored library
      const r = await fetch(`/api/snapshots/${id}/restore`, { method: 'POST' });
      if (!r.ok) throw new Error(r.status === 404 ? 'that restore point no longer exists' : 'HTTP ' + r.status);
      await reloadLibraryFromServer();
      showNotice(doneText);
      if (!document.getElementById('settingsBackdrop').classList.contains('hidden')) loadRestorePoints();
    } catch (e) {
      showNotice('Could not restore: ' + e.message, { ms: 10000 });
    }
  }

  function offerUndo(restoreId, text) {
    showNotice(text, restoreId ? { ms: 30000, action: { label: 'Undo', fn: () => undoToRestorePoint(restoreId) } } : {});
  }

  // ── Settings: restore points ──
  async function loadRestorePoints() {
    const box = document.getElementById('restorePointsList');
    if (!box) return;
    box.textContent = 'Loading…';
    try {
      const r = await fetch('/api/snapshots');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const { snapshots } = await r.json();
      box.textContent = '';
      if (!snapshots.length) { box.textContent = 'None yet. One is made automatically before each import or bulk sync.'; return; }
      for (const s of snapshots) {
        const row = document.createElement('div');
        row.className = 'restore-row';
        const info = document.createElement('div');
        info.className = 'restore-info';
        const label = document.createElement('div');
        label.className = 'restore-label';
        label.textContent = s.label;
        const meta = document.createElement('div');
        meta.className = 'settings-desc';
        meta.textContent = `${new Date(s.createdAt).toLocaleString()} · ${s.count} entr${s.count === 1 ? 'y' : 'ies'}`;
        info.append(label, meta);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-ghost';
        btn.textContent = 'Restore';
        btn.onclick = async () => {
          if (await askConfirm(`Replace your library with the ${s.count} entries saved at ${new Date(s.createdAt).toLocaleString()}?\nYour current library is saved as a restore point first.`, { title: 'Restore library', confirmLabel: 'Restore', danger: true })) {
            undoToRestorePoint(s.id, 'Restored. The library you had a moment ago is saved as the newest restore point.');
          }
        };
        row.append(info, btn);
        box.appendChild(row);
      }
    } catch (e) {
      box.textContent = 'Could not load restore points: ' + e.message;
    }
  }

  // ── Settings: database backups (admin) ──
  async function loadBackups() {
    const box = document.getElementById('backupsList');
    if (!box) return;
    box.textContent = 'Loading…';
    try {
      const r = await fetch('/api/admin/backups');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      renderBackups(box, (await r.json()).backups);
    } catch (e) {
      box.textContent = 'Could not load backups: ' + e.message;
    }
  }

  function renderBackups(box, backups) {
    box.textContent = '';
    if (!backups.length) { box.textContent = 'No backups yet.'; return; }
    for (const b of backups) {
      const row = document.createElement('div');
      row.className = 'restore-row';
      const info = document.createElement('div');
      info.className = 'restore-info';
      const label = document.createElement('div');
      label.className = 'restore-label';
      label.textContent = new Date(b.createdAt).toLocaleString();
      const meta = document.createElement('div');
      meta.className = 'settings-desc';
      meta.textContent = `${b.name} · ${(b.size / 1024).toFixed(0)} KB`;
      info.append(label, meta);
      const a = document.createElement('a');
      a.className = 'btn btn-ghost';
      a.href = '/api/admin/backups/' + encodeURIComponent(b.name);
      a.download = b.name;
      a.textContent = 'Download';
      row.append(info, a);
      box.appendChild(row);
    }
  }

  async function backupNow(btn) {
    btn.disabled = true;
    try {
      const r = await fetch('/api/admin/backups', { method: 'POST' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      renderBackups(document.getElementById('backupsList'), (await r.json()).backups);
      showNotice('Backup created.');
    } catch (e) {
      showNotice('Backup failed: ' + e.message, { ms: 10000 });
    } finally {
      btn.disabled = false;
    }
  }
