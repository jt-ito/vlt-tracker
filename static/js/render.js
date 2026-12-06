  // ── Helpers ──
  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHref(url) {
    if (!url || typeof url !== 'string') return '#';
    const trimmed = url.trim();
    if (/^https?:\/\//i.test(trimmed)) return escHtml(trimmed);
    return '#';
  }

  function progressLabel(entry) {
    const toNumOrNull = (v, isTotal = false) => {
      if (v == null) return null;
      const s = String(v).trim();
      if (!s || s === '?' || isNaN(Number(s))) return null;
      const n = Math.floor(Number(s));
      if (n < 0) return null;
      if (isTotal && n === 0) return null;
      return Math.min(n, 999999);
    };
    if (entry.progressType === 'volumes') {
      const r = toNumOrNull(entry.volumesRead) ?? '–';
      const t = toNumOrNull(entry.volumesTotal, true) ?? '?';
      return escHtml(`Vol. ${r} / ${t}`);
    } else if (entry.progressType === 'pages') {
      const r = toNumOrNull(entry.pagesRead) ?? '–';
      const t = toNumOrNull(entry.pagesTotal, true) ?? '?';
      return (r !== '–' || t !== '?') ? escHtml(`Pg. ${r} / ${t}`) : '';
    } else {
      const r = toNumOrNull(entry.chaptersRead) ?? '–';
      const t = toNumOrNull(entry.chaptersTotal, true) ?? '?';
      return (r !== '–' || t !== '?') ? escHtml(`Ch. ${r} / ${t}`) : '';
    }
  }

  function thumbHtml(entry, size = 'sm') {
    const cached = imageCacheMap.get(storeKey(entry.id));
    if (cached) {
      const safe = safeImgSrc(cached);
      if (safe) return `<img src="${safe}" loading="lazy" decoding="async" onerror="coverFallback(this)" alt="cover" />`;
    }
    if (entry.thumb) {
      const src = entry.thumb;
      const safe = safeImgSrc(src);
      if (safe) return `<img src="${safe}" loading="lazy" decoding="async" onerror="coverFallback(this)" alt="cover" />`;
    }
    return svgIcon('book-open');
  }

  function statusPill(status, extraClass = '') {
    const valid = STATUS_LABELS[status] ? status : 'planning';
    const label = STATUS_LABELS[valid] || 'Plan to Read';
    const safeExtra = extraClass ? ' ' + escHtml(extraClass) : '';
    return `<span class="status-pill s-${valid}${safeExtra}">${escHtml(label)}</span>`;
  }

  // ── Tag filter state ──
  // Map of tag (string) -> 'include' | 'exclude'
  const tagFilters = new Map();

  function toggleTagFilterPanel() {
    const panel = document.getElementById('tagFilterPanel');
    const isOpen = !panel.classList.contains('hidden');
    if (isOpen) { panel.classList.add('hidden'); return; }
    renderTagPills();
    panel.classList.remove('hidden');
  }

  function renderTagPills() {
    const counts = getAllTagCounts();
    const panel = document.getElementById('tagFilterPanel');
    if (!counts.size) {
      panel.innerHTML = '<span style="color:var(--text-muted);font-size:0.75rem">No tags in your list yet</span>';
      return;
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const pillsHtml = sorted.map(([tag]) => {
      const state = tagFilters.get(tag) || 'none';
      const cls = state === 'include' ? 'include' : state === 'exclude' ? 'exclude' : '';
      return `<button class="tf-pill ${cls}" onclick="cycleTagFilter(${escHtml(JSON.stringify(tag))})">${escHtml(tag)}</button>`;
    }).join('');
    panel.innerHTML = pillsHtml +
      `<button class="tf-clear-pill" onclick="clearTagFilters()" title="Clear all filters">${svgIcon('x')} Clear</button>`;
  }

  // Rebuild pills in-place without closing the panel
  function refreshTagPills() {
    const panel = document.getElementById('tagFilterPanel');
    if (!panel.classList.contains('hidden')) renderTagPills();
  }

  function getAllTagCounts() {
    const counts = new Map();
    for (const e of entries) {
      for (const t of (e.tags || [])) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return counts;
  }

  function cycleTagFilter(tag) {
    const cur = tagFilters.get(tag) || 'none';
    if (cur === 'none') tagFilters.set(tag, 'include');
    else if (cur === 'include') tagFilters.set(tag, 'exclude');
    else tagFilters.delete(tag);
    updateTagFilterBadge();
    refreshTagPills();
    renderEntries();
  }

  function clearTagFilters() {
    tagFilters.clear();
    updateTagFilterBadge();
    refreshTagPills();
    renderEntries();
  }

  function updateTagFilterBadge() {
    const count = tagFilters.size;
    const badge = document.getElementById('tagFilterBadge');
    const btn = document.getElementById('tagFilterBtn');
    badge.textContent = count;
    if (count > 0) { badge.classList.remove('hidden'); btn.classList.add('active'); }
    else { badge.classList.add('hidden'); btn.classList.remove('active'); }
  }

  // ── Render ──
  // Read / total for the entry's progress type; -1 when the total is unknown so those sort last.
  function progressFraction(e) {
    const read = (e.progressType === 'volumes' ? e.volumesRead : e.progressType === 'pages' ? e.pagesRead : e.chaptersRead) || 0;
    const total = e.progressType === 'volumes' ? e.volumesTotal : e.progressType === 'pages' ? e.pagesTotal : e.chaptersTotal;
    return total > 0 ? Math.min(read / total, 1) : -1;
  }

  function toggleNoCover(btn) {
    onlyNoCover = !onlyNoCover;
    btn.classList.toggle('active', onlyNoCover);
    btn.setAttribute('aria-pressed', String(onlyNoCover));
    renderEntries();
  }

  function toggleNew(btn) {
    onlyNew = !onlyNew;
    btn.classList.toggle('active', onlyNew);
    btn.setAttribute('aria-pressed', String(onlyNew));
    renderEntries();
  }

  // "+12 new": chapters released since you last read, for series you are reading
  function newPill(e) {
    const n = newChapterCount(e);
    return n > 0 ? `<span class="status-pill new-pill" title="${n} chapter${n === 1 ? '' : 's'} released since you last read">+${n} new</span>` : '';
  }

  function pubPill(e) {
    return e.pubStatus && PUB_LABELS[e.pubStatus] ? `<span class="status-pill pub-pill pub-${e.pubStatus}">${escHtml(PUB_LABELS[e.pubStatus])}</span>` : '';
  }

  function getFiltered() {
    const q = document.getElementById('searchInput').value.toLowerCase();
    const includes = [...tagFilters.entries()].filter(([,v]) => v === 'include').map(([k]) => k);
    const excludes = [...tagFilters.entries()].filter(([,v]) => v === 'exclude').map(([k]) => k);
    return entries
      .filter(e => currentFilter === 'all' || e.status === currentFilter)
      .filter(e => !onlyNoCover || !e.thumb)
      .filter(e => !onlyNew || newChapterCount(e) > 0)
      .filter(e => !currentList || (e.lists || []).includes(currentList))
      .filter(e => !q || e.title.toLowerCase().includes(q) || (e.author || '').toLowerCase().includes(q)
        || (e.altTitles || []).some(t => t.toLowerCase().includes(q)))
      .filter(e => includes.length === 0 || includes.every(t => (e.tags || []).includes(t)))
      .filter(e => excludes.length === 0 || !excludes.some(t => (e.tags || []).includes(t)))
      .sort((a, b) => {
        if (currentSort === 'title') return a.title.localeCompare(b.title);
        if (currentSort === 'dateAdded') return b.dateAdded - a.dateAdded;
        if (currentSort === 'status') return a.status.localeCompare(b.status);
        if (currentSort === 'updated') return (b.updatedAt || b.dateAdded || 0) - (a.updatedAt || a.dateAdded || 0);
        if (currentSort === 'progressPct') return progressFraction(b) - progressFraction(a) || a.title.localeCompare(b.title);
        if (currentSort === 'progress') {
          const pa = (a.progressType === 'volumes' ? a.volumesRead : a.chaptersRead) || 0;
          const pb = (b.progressType === 'volumes' ? b.volumesRead : b.chaptersRead) || 0;
          return pb - pa;
        }
        return 0;
      });
  }

  // Typing fires once per keystroke; wait for a short pause before rebuilding the list.
  let _searchTimer;
  function searchChanged() {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(renderEntries, 120);
  }

  function renderEntries() {
    updateBadges();
    const filtered = getFiltered();
    const container = document.getElementById('entriesContainer');
    document.getElementById('countDisplay').textContent =
      filtered.length === entries.length
        ? `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`
        : `Showing ${filtered.length} of ${entries.length}`;

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">${svgIcon('inbox')}</div>
          <div class="empty-title">${entries.length === 0 ? 'Your list is empty' : 'No matches found'}</div>
          <div class="empty-sub">${entries.length === 0 ? 'Click "+ Add Entry" to get started.' : 'Try adjusting your search or filter.'}</div>
        </div>`;
      return;
    }

    if (currentView === 'list') renderList(filtered, container);
    else if (currentView === 'compact') renderCompact(filtered, container);
    else if (currentView === 'grid') renderGrid(filtered, container);
    else if (currentView === 'links') renderLinks(filtered, container);
    if (typeof makeCardsAccessible === 'function') makeCardsAccessible(container);
  }

  function handleCardAuxClick(event, id) {
    if (event.button !== 1 || !settings.middleClickLink) return;
    if (event.target.closest('a') || event.target.closest('button')) return;
    const entry = entries.find(e => e.id === id);
    if (!entry?.link || !/^https?:\/\//i.test(entry.link.trim())) return;
    event.preventDefault();
    window.open(entry.link.trim(), '_blank', 'noopener,noreferrer');
  }

  function handleCardMouseDown(event) {
    if (event.button === 1 && settings.middleClickLink) {
      if (event.target.closest('a') || event.target.closest('button')) return;
      event.preventDefault();
    }
  }

  function renderList(filtered, container) {
    container.innerHTML = `<div class="entries-list">${filtered.map(e => `
      <div class="entry-card" onclick="openModal(${escHtml(JSON.stringify(e.id))})" onauxclick="handleCardAuxClick(event,${escHtml(JSON.stringify(e.id))})" onmousedown="handleCardMouseDown(event)">
        <div class="entry-thumb-sm">${thumbHtml(e)}</div>
        <div class="entry-info">
          <div class="entry-title">${escHtml(e.title)}</div>
          ${e.author ? `<div class="entry-author">by ${escHtml(e.author)}</div>` : ''}
          ${e.altTitles?.length ? `<div class="entry-alt-titles">aka: ${e.altTitles.slice(0,3).map(escHtml).join(' · ')}${e.altTitles.length > 3 ? ` +${e.altTitles.length - 3} more` : ''}</div>` : ''}
          <div class="entry-meta">
            ${statusPill(e.status)}
            ${pubPill(e)}
            ${newPill(e)}
            ${progressLabel(e) ? `<span class="progress-text">${progressLabel(e)}</span>` : ''}
            ${settings.showLinks !== false && e.link ? `<a class="entry-link" href="${safeHref(e.link)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escHtml(e.link)}</a>` : ''}
          </div>
          ${e.notes ? `<div class="notes-preview">${svgIcon('message-square')} ${escHtml(e.notes)}</div>` : ''}
          ${e.tags?.length ? `<div class="entry-tags">${e.tags.slice(0,8).map(t => `<span class="tag-pill">${escHtml(t)}</span>`).join('')}</div>` : ''}
        </div>
        <div class="entry-site-btns" onclick="event.stopPropagation()">
          <button class="btn-site" onclick="lookupOnSite('anilist', ${escHtml(JSON.stringify(e.title))}, ${escHtml(JSON.stringify(e.id))})" title="Lookup on AniList">
            <img class="site-logo" loading="lazy" decoding="async" src="https://anilist.co/img/icons/favicon-32x32.png" onerror="siteLogoFallback(this)" alt="AniList" />
            <span class="site-label">AniList</span>
          </button>
          <button class="btn-site btn-site-open" onclick="openAniList(${e.anilistId || 'null'}, ${escHtml(JSON.stringify(e.title))}, ${escHtml(JSON.stringify(e.link || ''))})" title="Open this title's AniList page in a new tab (searches AniList if it isn't linked yet)">
            <img class="site-logo" loading="lazy" decoding="async" src="https://anilist.co/img/icons/favicon-32x32.png" onerror="siteLogoFallback(this)" alt="" />
            <span class="site-label">Open ${svgIcon('external-link')}</span>
          </button>
          <button class="btn-site" onclick="syncProgress([${escHtml(JSON.stringify(e.id))}])" title="Refresh chapter / volume totals and publication status from AniList / MangaUpdates">
            <span class="site-glyph">${svgIcon('rotate-cw')}</span>
            <span class="site-label">Sync</span>
          </button>
          <button class="btn-site" onclick="lookupOnSite('mangaupdates', ${escHtml(JSON.stringify(e.title))}, ${escHtml(JSON.stringify(e.id))})" title="Lookup on MangaUpdates">
            <img class="site-logo" loading="lazy" decoding="async" src="https://external-content.duckduckgo.com/iu/?u=https%3A%2F%2Fencrypted-tbn0.gstatic.com%2Fimages%3Fq%3Dtbn%3AANd9GcQ8HPq8qdXYifvxu8XdsbuSiE4vjlLYw4k8kg%26s&f=1&nofb=1&ipt=67a46636722a9f680f9045b6fcaeeb7fe531f49d12494b4f03fd638bf1b31d08" onerror="this.style.display='none'" alt="MangaUpdates" style="border-radius:3px" />
            <span class="site-label">MangaUpd</span>
          </button>
          ${!(e.link && (e.link.includes('nhentai.net') || /^\d+$/.test(e.link))) ? `
          <button class="btn-site" onclick="lookupOnSite('nhentai', ${escHtml(JSON.stringify(e.title))}, ${escHtml(JSON.stringify(e.id))})" title="Lookup on NH">
            <img class="site-logo nh-logo" src="/static/img/nh-logo.svg" alt="" />
            <span class="site-label">NH</span>
          </button>
          ` : ''}
        </div>
      </div>`).join('')}</div>`;
  }

  function renderCompact(filtered, container) {
    container.innerHTML = `<div class="entries-compact">${filtered.map(e => `
      <div class="entry-compact-row" onclick="openModal(${escHtml(JSON.stringify(e.id))})" onauxclick="handleCardAuxClick(event,${escHtml(JSON.stringify(e.id))})" onmousedown="handleCardMouseDown(event)">
        <div class="compact-title">${escHtml(e.title)}</div>
        <div class="compact-author">${e.author ? escHtml(e.author) : '<span style="color:var(--text-muted);font-style:italic">Unknown</span>'}</div>
        <div class="compact-status">${statusPill(e.status)}${newPill(e)}</div>
        <div class="compact-progress">${progressLabel(e)}</div>
      </div>`).join('')}</div>`;
  }

  function renderGrid(filtered, container) {
    container.innerHTML = `<div class="entries-grid">${filtered.map(e => `
      <div class="entry-grid-card" onclick="openModal(${escHtml(JSON.stringify(e.id))})" onauxclick="handleCardAuxClick(event,${escHtml(JSON.stringify(e.id))})" onmousedown="handleCardMouseDown(event)">
        <div class="entry-thumb-lg">
          ${thumbHtml(e, 'lg')}
          <span class="status-pill thumb-status s-${e.status}">${STATUS_LABELS[e.status]}</span>
        </div>
        <div class="entry-grid-info">
          <div class="entry-grid-title">${escHtml(e.title)}</div>
          ${e.author ? `<div class="entry-grid-author">${escHtml(e.author)}</div>` : ''}
          ${e.altTitles?.length ? `<div class="entry-alt-titles">aka: ${e.altTitles.slice(0,2).map(escHtml).join(' · ')}</div>` : ''}
          ${progressLabel(e) ? `<div class="entry-grid-progress">${progressLabel(e)}</div>` : ''}
          ${e.tags?.length ? `<div class="entry-tags" style="margin-top:4px">${e.tags.slice(0,5).map(t => `<span class="tag-pill">${escHtml(t)}</span>`).join('')}</div>` : ''}
        </div>
      </div>`).join('')}</div>`;
  }

  function renderLinks(filtered, container) {
    container.innerHTML = `<div class="entries-links">${filtered.map(e => `
      <div class="entry-link-row" onclick="openModal(${escHtml(JSON.stringify(e.id))})" onauxclick="handleCardAuxClick(event,${escHtml(JSON.stringify(e.id))})" onmousedown="handleCardMouseDown(event)">
        ${statusPill(e.status)}
        <div class="link-main">
          <div class="link-title">
            ${e.link
              ? `<a href="${safeHref(e.link)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escHtml(e.title)}</a>`
              : escHtml(e.title)
            }
          </div>
          ${e.link
            ? `<a class="link-url" href="${safeHref(e.link)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escHtml(e.link)}</a>`
            : `<span class="no-link">No link</span>`
          }
        </div>
      </div>`).join('')}</div>`;
  }

  function updateBadges() {
    const counts = { reading:0, planning:0, completed:0, paused:0, rereading:0, dropped:0 };
    entries.forEach(e => { if (counts[e.status] != null) counts[e.status]++; });
    document.getElementById('badge-all').textContent = entries.length;
    const nb = document.getElementById('badge-new');
    if (nb) nb.textContent = entries.filter(e => newChapterCount(e) > 0).length;
    renderListsSidebar();
    Object.keys(counts).forEach(k => {
      const el = document.getElementById('badge-' + k);
      if (el) el.textContent = counts[k];
    });
  }

  // ── Import Menu (split button dropdown) ──
  function toggleImportMenu(e) {
    e.stopPropagation();
    document.getElementById('importDropdown').classList.toggle('hidden');
  }
  function closeImportMenu() {
    document.getElementById('importDropdown').classList.add('hidden');
  }

  function openSauceModal() {
    document.getElementById('sauceIdInput').value = '';
    document.getElementById('sauceBackdrop').classList.remove('hidden');
    setTimeout(() => document.getElementById('sauceIdInput').focus(), 50);
  }
  function closeSauceModal() {
    document.getElementById('sauceBackdrop').classList.add('hidden');
  }
  function sauceImport() {
    const raw = document.getElementById('sauceIdInput').value.trim();
    if (!raw) return;
    const match = raw.match(/\d+/);
    if (!match) return;
    const id = match[0];
    const url = `https://nhentai.net/g/${id}/`;
    closeSauceModal();
    openImportModal();
    document.getElementById('importUrl').value = url;
    scrapeUrl();
  }
  document.addEventListener('click', e => {
    closeImportMenu();
    const tagWrap = document.getElementById('tagFilterWrap');
    if (tagWrap && !tagWrap.contains(e.target)) {
      const panel = document.getElementById('tagFilterPanel');
      if (panel) panel.classList.add('hidden');
    }
  });
