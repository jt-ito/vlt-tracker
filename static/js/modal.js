  // ── Modal ──
  function openModal(id = null) {
    editingId = id;
    const entry = id ? entries.find(e => e.id === id) : null;

    document.getElementById('modalTitle').textContent = id ? 'Edit Entry' : 'Add Entry';
    document.getElementById('deleteBtn').classList.toggle('hidden', !id);

    document.getElementById('fTitle').value = entry?.title || '';
    document.getElementById('fAuthor').value = entry?.author || '';
    document.getElementById('fLink').value = entry?.link || '';
    document.getElementById('fThumb').value = entry?.thumb || '';
    document.getElementById('fStatus').value = entry?.status || 'reading';
    document.getElementById('fNotes').value = entry?.notes || '';
    document.getElementById('fTags').value = (entry?.tags || []).join(', ');
    renderTagsPreview();

    // Alt titles
    altTitlesState = [...(entry?.altTitles || [])];
    anilistIdState = entry?.anilistId || null;
    muIdState = entry?.muId || null;
    malIdState = entry?.malId || null;
    document.getElementById('fLists').value = (entry?.lists || []).join(', ');
    renderListChips();
    hideSuggestions();
    pubStatusState = entry?.pubStatus || null;
    document.getElementById('fNoCheck').checked = entry?.noCheck === true;
    renderAltTitlesPreview();

    // Progress type
    const pType = entry?.progressType || 'chapters';
    progressType = pType;
    updateProgressUI();
    // Show warning only if user had previously set a value
    document.getElementById('progressWarning').classList.add('hidden');

    if (pType === 'chapters') {
      document.getElementById('fChaptersRead').value = (entry?.chaptersRead != null && entry.chaptersRead >= 0) ? entry.chaptersRead : '';
      document.getElementById('fChaptersTotal').value = (entry?.chaptersTotal && entry.chaptersTotal > 0) ? entry.chaptersTotal : '';
      document.getElementById('fVolumesRead').value = '';
      document.getElementById('fVolumesTotal').value = '';
      document.getElementById('fPagesRead').value = '';
      document.getElementById('fPagesTotal').value = '';
    } else if (pType === 'volumes') {
      document.getElementById('fVolumesRead').value = (entry?.volumesRead != null && entry.volumesRead >= 0) ? entry.volumesRead : '';
      document.getElementById('fVolumesTotal').value = (entry?.volumesTotal && entry.volumesTotal > 0) ? entry.volumesTotal : '';
      document.getElementById('fChaptersRead').value = '';
      document.getElementById('fChaptersTotal').value = '';
      document.getElementById('fPagesRead').value = '';
      document.getElementById('fPagesTotal').value = '';
    } else {
      document.getElementById('fPagesRead').value = (entry?.pagesRead != null && entry.pagesRead >= 0) ? entry.pagesRead : '';
      document.getElementById('fPagesTotal').value = (entry?.pagesTotal && entry.pagesTotal > 0) ? entry.pagesTotal : '';
      document.getElementById('fChaptersRead').value = '';
      document.getElementById('fChaptersTotal').value = '';
      document.getElementById('fVolumesRead').value = '';
      document.getElementById('fVolumesTotal').value = '';
    }

    previewThumb();
    updateMoreDetails();
    // Reset dupe state
    document.getElementById('dupeWarning').classList.add('hidden');
    document.getElementById('saveBtnMain').textContent = 'Save';
    dupeConfirmed = false;
    document.getElementById('modalBackdrop').classList.remove('hidden');
    document.getElementById('fTitle').focus();
  }

  // "More details" stays closed on a blank form and opens when the entry has anything in it
  function updateMoreDetails() {
    const filled = document.getElementById('fLink').value.trim() || altTitlesState.length
      || document.getElementById('fLists').value.trim() || document.getElementById('fNoCheck').checked;
    document.getElementById('moreSection').open = !!filled;
  }

  function openMoreDetails(focusId) {
    document.getElementById('moreSection').open = true;
    const el = document.getElementById(focusId);
    if (el) { el.scrollIntoView({ block: 'nearest' }); el.focus(); }
  }

  function closeModal() {
    hideSuggestions();
    document.getElementById('modalBackdrop').classList.add('hidden');
    document.getElementById('dupeWarning').classList.add('hidden');
    document.getElementById('saveBtnMain').textContent = 'Save';
    dupeConfirmed = false;
    editingId = null;
    altTitlesState = [];
  }

  function backdropClick(e) {
    if (e.target === document.getElementById('modalBackdrop') && _backdropMousedownTarget === e.target) closeModal();
  }

  function setProgressType(type) {
    const hadValue =
      (progressType === 'chapters' && (document.getElementById('fChaptersRead').value || document.getElementById('fChaptersTotal').value)) ||
      (progressType === 'volumes'  && (document.getElementById('fVolumesRead').value  || document.getElementById('fVolumesTotal').value)) ||
      (progressType === 'pages'    && (document.getElementById('fPagesRead').value    || document.getElementById('fPagesTotal').value));

    if (type !== progressType) {
      if (hadValue) {
        document.getElementById('progressWarning').classList.remove('hidden');
      }
      // Clear all fields when switching
      document.getElementById('fChaptersRead').value = '';
      document.getElementById('fChaptersTotal').value = '';
      document.getElementById('fVolumesRead').value = '';
      document.getElementById('fVolumesTotal').value = '';
      document.getElementById('fPagesRead').value = '';
      document.getElementById('fPagesTotal').value = '';
      progressType = type;
      updateProgressUI();
    }
  }

  function updateProgressUI() {
    const isChapters = progressType === 'chapters';
    const isVolumes  = progressType === 'volumes';
    const isPages    = progressType === 'pages';
    document.getElementById('btnChapters').classList.toggle('active', isChapters);
    document.getElementById('btnVolumes').classList.toggle('active', isVolumes);
    document.getElementById('btnPages').classList.toggle('active', isPages);
    document.getElementById('chaptersField').classList.toggle('hidden', !isChapters);
    document.getElementById('chaptersField2').classList.toggle('hidden', !isChapters);
    document.getElementById('volumesField').classList.toggle('hidden', !isVolumes);
    document.getElementById('volumesField2').classList.toggle('hidden', !isVolumes);
    document.getElementById('pagesField').classList.toggle('hidden', !isPages);
    document.getElementById('pagesField2').classList.toggle('hidden', !isPages);
  }

  function safeImgSrc(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (/^(?:https?:\/\/|\/api\/proxy-img\?|data:image\/|blob:)/i.test(trimmed)) {
      return escHtml(trimmed);
    }
    return '';
  }

  function sanitizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id)
      ? raw.id
      : Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = String(raw.title || '').trim().slice(0, 500);
    if (!title) return null;
    const author = String(raw.author || '').trim().slice(0, 300);
    const rawLink = String(raw.link || '').trim();
    const link = /^https?:\/\//i.test(rawLink) ? rawLink.slice(0, 2000) : '';
    const rawThumb = String(raw.thumb || '').trim();
    const thumb = (/^(?:https?:\/\/|\/api\/proxy-img\?|data:image\/|blob:)/i.test(rawThumb)) ? rawThumb.slice(0, 4000) : '';
    const validStatuses = ['reading', 'planning', 'completed', 'paused', 'rereading', 'dropped'];
    const status = validStatuses.includes(raw.status) ? raw.status : 'planning';
    const notes = String(raw.notes || '').trim().slice(0, 5000);
    const validProgressTypes = ['chapters', 'volumes', 'pages'];
    const progressType = validProgressTypes.includes(raw.progressType) ? raw.progressType : 'chapters';
    const toIntOrNull = v => {
      if (v == null) return null;
      const s = String(v).trim();
      if (!s || s === '?' || isNaN(Number(s))) return null;
      const n = Math.floor(Number(s));
      return n >= 0 ? Math.min(n, 999999) : null;
    };
    const toTotalOrNull = v => {
      const n = toIntOrNull(v);
      return (n != null && n > 0) ? n : null;
    };
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map(t => String(t || '').trim().slice(0, 100)).filter(Boolean).slice(0, 100)
      : [];
    const altTitles = Array.isArray(raw.altTitles)
      ? raw.altTitles.map(t => String(t || '').trim().slice(0, 500)).filter(Boolean).slice(0, 50)
      : [];
    const dateAdded = (typeof raw.dateAdded === 'number' && raw.dateAdded > 0) ? raw.dateAdded : Date.now();
    const aid = Number(raw.anilistId);
    const anilistId = Number.isInteger(aid) && aid > 0 && aid < 2147483648 ? aid : null;
    const mid = Number(raw.muId);
    const muId = Number.isSafeInteger(mid) && mid > 0 ? mid : null;
    const pubStatus = ['releasing', 'finished', 'hiatus', 'cancelled', 'upcoming'].includes(raw.pubStatus) ? raw.pubStatus : null;
    const upd = Number(raw.updatedAt);
    const updatedAt = Number.isFinite(upd) && upd > 0 ? upd : null;
    const mal = Number(raw.malId);
    const malId = Number.isSafeInteger(mal) && mal > 0 ? mal : null;
    const lat = Number(raw.latestChapter);
    const latestChapter = raw.latestChapter != null && Number.isFinite(lat) && lat >= 0 && lat < 1000000 ? Math.floor(lat) : null;
    const cmp = Number(raw.completedAt);
    const completedAt = Number.isFinite(cmp) && cmp > 0 ? cmp : null;
    const lists = Array.isArray(raw.lists)
      ? [...new Set(raw.lists.map(t => String(t || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 20)
      : [];

    return {
      id,
      title,
      author,
      link,
      thumb,
      status,
      notes,
      progressType,
      chaptersRead: toIntOrNull(raw.chaptersRead),
      chaptersTotal: toTotalOrNull(raw.chaptersTotal),
      volumesRead: toIntOrNull(raw.volumesRead),
      volumesTotal: toTotalOrNull(raw.volumesTotal),
      pagesRead: toIntOrNull(raw.pagesRead),
      pagesTotal: toTotalOrNull(raw.pagesTotal),
      tags,
      altTitles,
      lists,
      latestChapter,
      anilistId,
      muId,
      malId,
      pubStatus,
      updatedAt,
      completedAt,
      noCheck: raw.noCheck === true,
      dateAdded,
    };
  }

  function previewThumb() {
    const rawUrl = document.getElementById('fThumb').value.trim();
    const preview = document.getElementById('thumbPreview');
    const url = rawUrl;
    const safe = safeImgSrc(url);
    if (safe) {
      preview.innerHTML = `<img src="${safe}" onerror="coverFallback(this)" alt="thumb" />`;
    } else {
      preview.innerHTML = svgIcon('book-open');
    }
  }

  function saveEntry() {
    const title = document.getElementById('fTitle').value.trim();
    if (!title) {
      document.getElementById('fTitle').focus();
      document.getElementById('fTitle').style.borderColor = '#ef4444';
      setTimeout(() => document.getElementById('fTitle').style.borderColor = '', 1500);
      return;
    }

    const link = document.getElementById('fLink').value.trim();

    // Duplicate detection (first save attempt only)
    if (!dupeConfirmed) {
      const dupe = findDuplicate({ title, altTitles: altTitlesState, link, anilistId: anilistIdState, muId: muIdState }, editingId);
      const dupeMsg = dupe ? `Looks like "${dupe.entry.title}" (${dupe.reason}) — click Save anyway to add regardless.` : '';
      if (dupeMsg) {
        document.getElementById('dupeDetail').textContent = dupeMsg;
        document.getElementById('dupeWarning').classList.remove('hidden');
        document.getElementById('dupeWarning').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        document.getElementById('saveBtnMain').textContent = 'Save anyway';
        dupeConfirmed = true;
        return;
      }
    }

    const prev = editingId ? entries.find(e => e.id === editingId) : null;
    const status = document.getElementById('fStatus').value;
    const entry = sanitizeEntry({
      id: editingId || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
      title,
      author: document.getElementById('fAuthor').value,
      link,
      thumb: document.getElementById('fThumb').value,
      status: document.getElementById('fStatus').value,
      notes: document.getElementById('fNotes').value,
      progressType,
      chaptersRead: document.getElementById('fChaptersRead').value,
      chaptersTotal: document.getElementById('fChaptersTotal').value,
      volumesRead: document.getElementById('fVolumesRead').value,
      volumesTotal: document.getElementById('fVolumesTotal').value,
      pagesRead: document.getElementById('fPagesRead').value,
      pagesTotal: document.getElementById('fPagesTotal').value,
      tags: document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean),
      altTitles: altTitlesState.length ? [...altTitlesState] : [],
      lists: document.getElementById('fLists').value.split(',').map(t => t.trim()).filter(Boolean),
      latestChapter: prev?.latestChapter ?? null,
      anilistId: anilistIdState,
      muId: muIdState,
      malId: malIdState,
      pubStatus: pubStatusState,
      noCheck: document.getElementById('fNoCheck').checked,
      updatedAt: Date.now(),
      // when it was finished: stamped on the change to Completed, kept while it stays Completed
      completedAt: status !== 'completed' ? null : (prev?.status === 'completed' && prev.completedAt ? prev.completedAt : Date.now()),
      dateAdded: editingId ? (entries.find(e => e.id === editingId)?.dateAdded || Date.now()) : Date.now(),
    });
    if (!entry) return;

    if (editingId) {
      const idx = entries.findIndex(e => e.id === editingId);
      entries[idx] = entry;
    } else {
      entries.push(entry);
    }

    save();
    closeModal();
    renderEntries();
    // Cache cover image if enabled
    if (settings.cacheImages && entry.thumb) {
      cacheThumb(entry.id, entry.thumb);
    } else if (!settings.cacheImages) {
      removeFromImageCache(entry.id);
    }
  }

  async function deleteEntry() {
    if (!editingId) return;
    if (!await askConfirm('Delete this entry? This cannot be undone.', { title: 'Delete entry', confirmLabel: 'Delete', danger: true })) return;
    const removedId = editingId;
    entries = entries.filter(e => e.id !== editingId);
    removeFromImageCache(removedId);
    save();
    closeModal();
    renderEntries();
  }
