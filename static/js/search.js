  // ── Search AniList while adding an entry ─────────────────────────────────────
  // Typing a title in the Add Entry dialog lists matching series with covers. Picking one fills
  // the title, author, cover, tags, alternative titles, totals and stores the AniList / MAL ids.

  const SUGGEST_QUERY = 'query($s:String){Page(perPage:6){media(search:$s,type:MANGA,sort:SEARCH_MATCH){id idMal status chapters volumes format startDate{year} title{romaji english native} synonyms coverImage{medium large} staff(perPage:2){nodes{name{full}}} genres tags{name rank}}}}';
  let _suggestTimer = null;
  let _suggestSeq = 0; // a newer search makes older, slower answers irrelevant
  let _suggestItems = [];
  let _suggestActive = -1;

  function suggestBox() { return document.getElementById('titleSuggest'); }

  function hideSuggestions() {
    clearTimeout(_suggestTimer);
    _suggestSeq++;
    _suggestItems = [];
    _suggestActive = -1;
    const box = suggestBox();
    if (box) { box.classList.add('hidden'); box.textContent = ''; }
    const input = document.getElementById('fTitle');
    input?.setAttribute('aria-expanded', 'false');
    input?.removeAttribute('aria-activedescendant');
  }

  function onTitleInput() {
    clearTimeout(_suggestTimer);
    const q = document.getElementById('fTitle').value.trim();
    if (editingId || q.length < 3) { hideSuggestions(); return; } // only when creating a new entry
    _suggestTimer = setTimeout(() => searchAniListSuggestions(q), 450);
  }

  function suggestMessage(text) {
    const box = suggestBox();
    box.textContent = '';
    const p = document.createElement('div');
    p.className = 'suggest-msg';
    p.textContent = text;
    box.appendChild(p);
    box.classList.remove('hidden');
  }

  async function searchAniListSuggestions(q) {
    const seq = ++_suggestSeq;
    suggestMessage('Searching AniList…');
    try {
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: SUGGEST_QUERY, variables: { s: q } }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const media = (await res.json()).data?.Page?.media || [];
      if (seq !== _suggestSeq) return;
      if (!media.length) { suggestMessage('No AniList matches. You can still add it manually.'); return; }
      renderSuggestions(media);
    } catch (_) {
      if (seq === _suggestSeq) suggestMessage('AniList search is unavailable right now.');
    }
  }

  const mediaTitle = m => (m.title.english || m.title.romaji || m.title.native || '').trim();

  function renderSuggestions(media) {
    const box = suggestBox();
    box.textContent = '';
    _suggestItems = media;
    _suggestActive = -1;
    media.forEach((m, i) => {
      const dup = findDuplicate({ title: mediaTitle(m), altTitles: [m.title.romaji, m.title.native], anilistId: m.id }, null);
      const row = document.createElement('div');
      row.className = 'suggest-row';
      row.id = 'suggest-' + i;
      row.setAttribute('role', 'option');
      row.onmousedown = e => { e.preventDefault(); pickSuggestion(i); }; // before the input loses focus

      const cover = document.createElement('img');
      cover.className = 'suggest-cover';
      cover.alt = '';
      const url = m.coverImage?.medium || '';
      if (/^https:\/\//i.test(url)) cover.src = url;
      row.appendChild(cover);

      const text = document.createElement('div');
      text.className = 'suggest-text';
      const title = document.createElement('div');
      title.className = 'suggest-title';
      title.textContent = mediaTitle(m);
      const sub = document.createElement('div');
      sub.className = 'suggest-sub';
      const staff = (m.staff?.nodes || []).map(n => n.name?.full).filter(Boolean).join(', ');
      sub.textContent = [String(m.format || '').replace(/_/g, ' ').toLowerCase(), m.startDate?.year, PUB_LABELS[mapAniListStatus(m.status)], staff].filter(Boolean).join(' · ');
      text.append(title, sub);
      row.appendChild(text);

      if (dup) {
        const badge = document.createElement('span');
        badge.className = 'suggest-badge';
        badge.textContent = 'In library';
        row.appendChild(badge);
      }
      box.appendChild(row);
    });
    box.classList.remove('hidden');
    const input = document.getElementById('fTitle');
    input.setAttribute('aria-expanded', 'true');
  }

  function setSuggestActive(i) {
    const rows = suggestBox().querySelectorAll('.suggest-row');
    if (!rows.length) return;
    _suggestActive = (i + rows.length) % rows.length;
    rows.forEach((r, k) => { r.classList.toggle('active', k === _suggestActive); r.setAttribute('aria-selected', String(k === _suggestActive)); });
    document.getElementById('fTitle').setAttribute('aria-activedescendant', rows[_suggestActive].id);
    rows[_suggestActive].scrollIntoView({ block: 'nearest' });
  }

  function titleKeydown(e) {
    if (suggestBox().classList.contains('hidden') || !_suggestItems.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setSuggestActive(_suggestActive + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSuggestActive(_suggestActive - 1); }
    else if (e.key === 'Enter' && _suggestActive >= 0) { e.preventDefault(); pickSuggestion(_suggestActive); }
    else if (e.key === 'Escape') { e.stopPropagation(); hideSuggestions(); } // close the list, not the dialog
  }

  function pickSuggestion(i) {
    const m = _suggestItems[i];
    if (!m) return;
    hideSuggestions();
    const title = mediaTitle(m);
    document.getElementById('fTitle').value = title;
    const author = [...new Set((m.staff?.nodes || []).map(n => n.name?.full).filter(Boolean))].join(', ');
    if (author) document.getElementById('fAuthor').value = author;
    if (/^https:\/\//i.test(m.coverImage?.large || '')) { document.getElementById('fThumb').value = m.coverImage.large; previewThumb(); }

    const tags = [
      ...(m.genres || []),
      ...(m.tags || []).slice().sort((a, b) => (b.rank || 0) - (a.rank || 0)).filter(t => t.rank >= 60).map(t => t.name),
    ];
    if (tags.length) {
      const existing = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
      document.getElementById('fTags').value = [...new Set([...existing, ...tags])].join(', ');
      renderTagsPreview();
    }
    altTitlesState = [...new Set([...altTitlesState, m.title.romaji, m.title.english, m.title.native, ...(m.synonyms || []).slice(0, 5)]
      .map(t => (t || '').trim()).filter(t => t && t !== title))].slice(0, 25);
    renderAltTitlesPreview();

    const ch = positiveInt(m.chapters), vol = positiveInt(m.volumes);
    if (ch && !document.getElementById('fChaptersTotal').value.trim()) document.getElementById('fChaptersTotal').value = ch;
    if (vol && !document.getElementById('fVolumesTotal').value.trim()) document.getElementById('fVolumesTotal').value = vol;

    anilistIdState = m.id;
    malIdState = m.idMal || null;
    pubStatusState = mapAniListStatus(m.status);
    document.getElementById('fAuthor').focus();
  }
