  // ── Duplicate detection ──────────────────────────────────────────────────────
  // Two entries are the same series when they share an AniList id, a MangaUpdates id,
  // a link (ignoring scheme, "www." and trailing slashes), or any title / alternative
  // title once case, accents and punctuation are stripped.

  function normTitle(t) {
    return String(t || '')
      .normalize('NFKD').replace(/[\u0300-\u036f]/g, '') // drop Latin accents
      .normalize('NFKC') // recompose kana with dakuten (ピ stays ピ)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function normLink(u) {
    try {
      const x = new URL(u);
      return (x.hostname.replace(/^www\./i, '') + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase();
    } catch (_) {
      return String(u || '').trim().toLowerCase();
    }
  }

  function titleKeys(e) {
    return new Set([e.title, ...(e.altTitles || [])].map(normTitle).filter(k => k.length >= 2));
  }

  // Lookup tables over a list of entries. Bulk imports build one and call add() per new entry.
  function dupIndex(list = entries) {
    const idx = { ani: new Map(), mu: new Map(), link: new Map(), title: new Map() };
    idx.add = e => {
      if (e.anilistId) idx.ani.set(e.anilistId, e);
      if (e.muId) idx.mu.set(e.muId, e);
      if (e.link) idx.link.set(normLink(e.link), e);
      for (const k of titleKeys(e)) if (!idx.title.has(k)) idx.title.set(k, e);
    };
    list.forEach(idx.add);
    return idx;
  }

  // candidate: { title, altTitles?, link?, anilistId?, muId? }
  // Returns { entry, reason } for the first existing entry that looks like the same series, else null.
  function findDuplicate(candidate, excludeId = null, idx = dupIndex(entries.filter(e => e.id !== excludeId))) {
    let hit;
    if (candidate.anilistId && (hit = idx.ani.get(candidate.anilistId))) return { entry: hit, reason: 'same AniList id' };
    if (candidate.muId && (hit = idx.mu.get(candidate.muId))) return { entry: hit, reason: 'same MangaUpdates id' };
    if (candidate.link && (hit = idx.link.get(normLink(candidate.link)))) return { entry: hit, reason: 'same link' };
    for (const k of titleKeys(candidate)) {
      if ((hit = idx.title.get(k))) return { entry: hit, reason: k === normTitle(hit.title) ? 'same title' : 'matching alternative title' };
    }
    return null;
  }
