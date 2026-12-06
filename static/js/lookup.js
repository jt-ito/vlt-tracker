  function renderTagsPreview() {
    const tags = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
    const el = document.getElementById('tagsPreview');
    if (!tags.length) {
      el.innerHTML = '<span class="tags-empty">No tags yet — click Lookup Tags or import from a link</span>';
      return;
    }
    el.innerHTML = tags.map(t =>
      `<span class="tag-pill-rm">${escHtml(t)}<span class="rm-x" title="Remove" onclick="removeTag(${escHtml(JSON.stringify(t))})">×</span></span>`
    ).join('');
  }

  function removeTag(tag) {
    const cur = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
    document.getElementById('fTags').value = cur.filter(t => t !== tag).join(', ');
    renderTagsPreview();
  }

  async function lookupFromAniList() {
    const title = document.getElementById('fTitle').value.trim();
    if (!title) { document.getElementById('fTitle').focus(); return; }
    openLookupLog();
    logLine(`:search: "${title}" — AniList`, 'info');
    logLine(':hourglass: Querying AniList…');
    try {
      const query = `query($s:String){Media(search:$s,type:MANGA,sort:SEARCH_MATCH){id idMal status chapters volumes title{romaji english}coverImage{large}staff(perPage:1){nodes{name{full}}}description(asHtml:false)genres tags{name rank}}}`;
      const res = await Promise.race([
        fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query, variables: { s: title } }),
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      const media = json.data?.Media;
      if (!media) throw new Error('no results');
      const pickedTitle = media.title.english || media.title.romaji || '';
      const author = media.staff?.nodes?.[0]?.name?.full || '';
      const image = media.coverImage?.large || '';
      const tags = [
        ...(media.genres || []),
        ...(media.tags || []).slice().sort((a,b) => (b.rank||0) - (a.rank||0)).filter(t => t.rank >= 60).map(t => t.name),
      ];
      if (pickedTitle) { document.getElementById('fTitle').value = pickedTitle; logLine(`:type: Title: ${pickedTitle}`, 'ok'); }
      if (author) { document.getElementById('fAuthor').value = author; logLine(`:pen-line: Author: ${author}`, 'ok'); }
      if (media.id) anilistIdState = media.id;
      if (media.idMal) malIdState = media.idMal;
      pubStatusState = mapAniListStatus(media.status) || pubStatusState;
      if (image && settings.keepScrapedImage && document.getElementById('fThumb').value.trim()) {
        logLine(':image: Kept existing cover (setting enabled)', 'info');
      } else if (image) {
        document.getElementById('fThumb').value = image; previewThumb(); logLine(':image: Cover image updated', 'ok');
      }
      if (tags.length) {
        const existing = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
        const merged = [...new Set([...existing, ...tags])];
        document.getElementById('fTags').value = merged.join(', ');
        renderTagsPreview();
        logLine(`:tag: ${tags.length} tags applied`, 'ok');
      }
      if (!pickedTitle && !author && !image && !tags.length) logLine(':triangle-alert: No data found', 'err');
    } catch(e) {
      logLine(':circle-x: AniList error: ' + e.message, 'err');
    }
  }

  async function lookupFromMangaUpdates() {
    const title = document.getElementById('fTitle').value.trim();
    if (!title) { document.getElementById('fTitle').focus(); return; }
    openLookupLog();
    logLine(`:search: "${title}" — MangaUpdates`, 'info');
    logLine(':hourglass: Querying MangaUpdates…');
    try {
      const res = await Promise.race([
        fetchMangaUpdatesSearch(title),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      const record = json.results?.[0]?.record;
      if (!record) throw new Error('no results');
      const pickedTitle = record.title || '';
      const author = (record.authors || [])[0]?.name || '';
      const image = record.image?.url?.original || record.image?.url?.thumb || '';
      const genres = (record.genres || []).map(g => g.genre).filter(Boolean);
      let tags = [...genres];
      const seriesId = record.series_id;
      if (seriesId) muIdState = seriesId;
      if (seriesId) {
        try {
          const catRes = await Promise.race([
            fetchMangaUpdatesCategories(seriesId),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
          ]);
          if (catRes.ok) {
            const catJson = await catRes.json();
            const cats = (catJson.categories || []).sort((a,b)=>(b.votes_plus||0)-(a.votes_plus||0)).slice(0,12).map(c=>c.category).filter(Boolean);
            tags = [...new Set([...tags, ...cats])];
          }
        } catch(_) {}
      }
      if (pickedTitle) { document.getElementById('fTitle').value = pickedTitle; logLine(`:type: Title: ${pickedTitle}`, 'ok'); }
      if (author) { document.getElementById('fAuthor').value = author; logLine(`:pen-line: Author: ${author}`, 'ok'); }
      if (image) { document.getElementById('fThumb').value = image; previewThumb(); logLine(':image: Cover image updated', 'ok'); }
      if (tags.length) {
        const existing = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
        const merged = [...new Set([...existing, ...tags])];
        document.getElementById('fTags').value = merged.join(', ');
        renderTagsPreview();
        logLine(`:tag: ${tags.length} tags applied`, 'ok');
      }
      if (!pickedTitle && !author && !image && !tags.length) logLine(':triangle-alert: No data found', 'err');
    } catch(e) {
      logLine(':circle-x: MangaUpdates error: ' + e.message, 'err');
    }
  }

  async function lookupFromNH() {
    const title = document.getElementById('fTitle').value.trim();
    if (!title) { document.getElementById('fTitle').focus(); return; }
    
    const authorStr = document.getElementById('fAuthor').value.trim();

    openLookupLog();
    logLine(`:search: "${title}" — NH`, 'info');
    logLine(':hourglass: Querying NH…');
    try {
      const allRawTitles = [title, ...altTitlesState].filter(Boolean);
      const parts = [];
      for (const t of allRawTitles) {
        parts.push(...t.split(/[|~｜]/).map(s => s.trim()).filter(Boolean));
      }
      
      const isCJK = s => /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(s);
      const isLatin = s => /^[\x00-\x7f\s\-'.,!?()[\]]+$/.test(s);
      
      let enTitle = null, roTitle = null, jaTitle = null;
      for (const p of parts) {
          if (isCJK(p)) jaTitle = jaTitle || p;
          else if (isLatin(p)) {
              const lang = guessLatinLanguage(p);
              if (lang === 'en') enTitle = enTitle || p;
              else if (lang === 'ja-ro') roTitle = roTitle || p;
          }
      }
      
      const queries = [];
      const bestTitle = enTitle || roTitle || jaTitle || title;

      if (authorStr) {
          const firstAuthor = authorStr.split(',')[0].trim();
          const authorQuery = `artist:"${firstAuthor}"`;
          
          queries.push(`${authorQuery} "${bestTitle}"`);
          
          const words = bestTitle.split(/\s+/).filter(w => w.length > 2);
          for (const word of words) {
              queries.push(`${authorQuery} "${word}"`);
          }
          queries.push(authorQuery);
      }
      
      if (enTitle) queries.push(enTitle);
      if (roTitle) queries.push(roTitle);
      if (jaTitle) queries.push(jaTitle);
      if (queries.length === 0 || !queries.includes(title)) queries.push(title);
      
      const uniqueQueries = [...new Set(queries)];
      
      let finalResult = null;
      for (const q of uniqueQueries) {
          logLine(`:search: Query: ${q}`);
          const res = await fetch(`/api/nh/search?q=${encodeURIComponent(q)}`);
          if (res.ok) {
              const json = await res.json();
              if (json.results && json.results.length > 0) {
                  finalResult = json.results[0];
                  break;
              }
          }
      }

      if (!finalResult) {
        logLine(':triangle-alert: No data found', 'err');
        return;
      }
      
      const r = finalResult;
      if (r.title) { document.getElementById('fTitle').value = r.title; logLine(`:type: Title: ${r.title}`, 'ok'); }
      if (r.author) { document.getElementById('fAuthor').value = r.author; logLine(`:pen-line: Author: ${r.author}`, 'ok'); }
      if (r.image) { document.getElementById('fThumb').value = r.image; previewThumb(); logLine(':image: Cover image updated', 'ok'); }
      if (r.tags && r.tags.length) {
        const existing = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
        const merged = [...new Set([...existing, ...r.tags])];
        document.getElementById('fTags').value = merged.join(', ');
        renderTagsPreview();
        logLine(`:tag: ${r.tags.length} tags applied`, 'ok');
      }
    } catch(e) {
      logLine(':circle-x: NH error: ' + e.message, 'err');
    }
  }

  async function lookupOnSite(site, title, entryId) {
    openLookupLog();
    const siteName = site === 'anilist' ? 'AniList' : site === 'mangaupdates' ? 'MangaUpdates' : 'NH';
    logLine(`:search: "${title}" — ${siteName}`, 'info');
    logLine(':hourglass: Looking up…');
    try {
      let result = null;
      if (site === 'nhentai') {
        const e = entries.find(x => x.id === entryId);
        if (!e) throw new Error('Entry not found');
        
        // 1. Extract titles
        const allRawTitles = [e.title, ...(e.altTitles || [])].filter(Boolean);
        const parts = [];
        for (const t of allRawTitles) {
            parts.push(...t.split(/[|｜]/).map(s => s.trim()).filter(Boolean));
        }
        
        const isCJK = s => /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(s);
        const isLatin = s => /^[\x00-\x7f\s\-'.,!?()[\]]+$/.test(s);
        
        let enTitle = null, roTitle = null, jaTitle = null;
        for (const p of parts) {
            if (isCJK(p)) jaTitle = jaTitle || p;
            else if (isLatin(p)) {
                const lang = guessLatinLanguage(p);
                if (lang === 'en') enTitle = enTitle || p;
                else if (lang === 'ja-ro') roTitle = roTitle || p;
            }
        }
        
        // 2. Build queries in order of priority
        const queries = [];
        if (enTitle) queries.push(enTitle);
        if (roTitle) queries.push(roTitle);
        if (jaTitle) queries.push(jaTitle);
        if (e.author) {
            const authorQuery = `artist:"${e.author}"`;
            // Add author tag along with the best title we have
            const bestTitle = enTitle || roTitle || jaTitle || e.title;
            queries.push(`${authorQuery} "${bestTitle}"`);
            queries.push(authorQuery);
        }
        
        if (queries.length === 0) queries.push(e.title);
        
        // 3. Search sequentially
        for (const q of queries) {
            logLine(`:search: Query: ${q}`);
            const searchResp = await fetch(`/api/nh/search?q=${encodeURIComponent(q)}`);
            if (searchResp.ok) {
                const json = await searchResp.json();
                if (json.results && json.results.length > 0) {
                    const r = json.results[0];
                    result = {
                        title: r.title,
                        author: r.author,
                        image: r.image,
                        tags: r.tags,
                        url: r.url
                    };
                    break;
                }
            }
        }
      } else if (site === 'anilist') {
        const query = `query($s:String){Media(search:$s,type:MANGA,sort:SEARCH_MATCH){id idMal status chapters volumes title{romaji english}coverImage{large}staff(perPage:1){nodes{name{full}}}genres tags{name rank}}}`;
        const res = await Promise.race([
          fetch('https://graphql.anilist.co', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query, variables: { s: title } }),
          }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
        ]);
        if (res.ok) {
          const json = await res.json();
          const media = json.data?.Media;
          if (media) {
            result = {
              anilistId: media.id,
              malId: media.idMal || null,
              pubStatus: mapAniListStatus(media.status),
              title: media.title.english || media.title.romaji || '',
              author: media.staff?.nodes?.[0]?.name?.full || '',
              image: media.coverImage?.large || '',
              tags: [...(media.genres || []), ...(media.tags || []).slice().sort((a,b)=>(b.rank||0)-(a.rank||0)).filter(t => t.rank >= 60).map(t => t.name)],
            };
          }
        }
      } else {
        const res = await Promise.race([
          fetchMangaUpdatesSearch(title),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
        ]);
        if (res.ok) {
          const json = await res.json();
          const record = json.results?.[0]?.record;
          if (record) {
            result = {
              title: record.title || '',
              muId: record.series_id || null,
              author: (record.authors || [])[0]?.name || '',
              image: record.image?.url?.original || record.image?.url?.thumb || '',
              tags: (record.genres || []).map(g => g.genre).filter(Boolean),
            };
          }
        }
      }
      if (!result) { logLine(':triangle-alert: No results found', 'err'); return; }
      if (result.title) logLine(`:type: Title: ${result.title}`, 'ok');
      if (result.author) logLine(`:pen-line: Author: ${result.author}`, 'ok');
      if (result.image) logLine(':image: Cover image found', 'ok');
      if (result.tags.length) logLine(`:tag: Tags: ${result.tags.slice(0,6).join(', ')}${result.tags.length > 6 ? '…' : ''}`, 'ok');
      
      // If it's NH, inject a link log and save the URL.
      if (site === 'nhentai' && result.url) {
          logLine(':link: Link: ' + result.url, 'ok');
      }
      
      // Inject an Apply button into the log
      const applyBtn = document.createElement('button');
      applyBtn.className = 'btn btn-primary';
      applyBtn.style.cssText = 'margin-top:8px;font-size:0.78rem;padding:4px 14px';
      applyBtn.innerHTML = iconText('plus', 'Apply to entry');
      applyBtn.onclick = async () => {
        const entry = entries.find(x => x.id === entryId);
        if (!entry) return;
        let changes = [];
        if (result.title && !entry.title) { entry.title = result.title; changes.push('Title'); }
        if (result.author && !entry.author) { entry.author = result.author; changes.push('Author'); }
        // AniList covers replace the current one unless the keep-existing setting is on
        const replaceImg = site === 'anilist' && !settings.keepScrapedImage;
        if (result.image && (!entry.thumb || replaceImg) && entry.thumb !== result.image) { entry.thumb = result.image; changes.push('Cover image'); }
        if (result.anilistId && entry.anilistId !== result.anilistId) { entry.anilistId = result.anilistId; changes.push('AniList link'); }
        if (result.malId && entry.malId !== result.malId) { entry.malId = result.malId; changes.push('MAL link'); }
        if (result.muId && entry.muId !== result.muId) { entry.muId = result.muId; changes.push('MangaUpdates link'); }
        if (result.pubStatus && entry.pubStatus !== result.pubStatus) { entry.pubStatus = result.pubStatus; changes.push('Status'); }
        if (site === 'nhentai' && result.url && !entry.link) {
          entry.link = result.url;
          changes.push('Link');
        }
        if (result.tags && result.tags.length) {
          const current = new Set(entry.tags || []);
          let added = 0;
          for (const t of result.tags) {
            if (!current.has(t)) {
              current.add(t);
              added++;
            }
          }
          if (added > 0) {
            entry.tags = [...current];
            changes.push(`${added} tags`);
          }
        }
        
        if (changes.length > 0) {
          entry.updatedAt = Date.now();
          save();
          if (settings.cacheImages && entry.thumb) cacheThumb(entry.id, entry.thumb);
          renderEntries();
          logLine(`:circle-check: Applied: ${changes.join(', ')}`, 'ok');
          applyBtn.style.display = 'none';
        } else {
          logLine(':info: Entry already has all data.', 'info');
          applyBtn.textContent = 'Already applied';
        }
      };
      document.getElementById('lookupLogBody').appendChild(applyBtn);
    } catch(e) {
      logLine(':circle-x: Error: ' + e.message, 'err');
    }
  }

  function openAniList(id, title, link) {
    const fromLink = String(link || '').match(/^https?:\/\/anilist\.co\/manga\/(\d+)/i);
    const mid = id || (fromLink && Number(fromLink[1]));
    if (mid) window.open('https://anilist.co/manga/' + mid, '_blank', 'noopener,noreferrer');
    else openOnSite('anilist', title);
  }

  function openOnSite(site, title) {
    if (!title || !title.trim()) return;
    const q = encodeURIComponent(title.trim());
    const url = site === 'anilist'
      ? `https://anilist.co/search/manga?search=${q}`
      : `https://www.mangaupdates.com/series.html?search=${q}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function openLookupLog() {
    document.getElementById('lookupLogBody').innerHTML = '';
    document.getElementById('lookupLog').classList.add('open');
  }
  function closeLookupLog() {
    document.getElementById('lookupLog').classList.remove('open');
  }
  function logLine(msg, type = '') {
    const el = document.createElement('div');
    el.className = 'log-line' + (type ? ' ' + type : '');
    // a leading ":name: " becomes a Lucide icon; the rest stays plain text
    const m = /^:([a-z0-9-]+): /.exec(msg);
    if (m) { el.innerHTML = svgIcon(m[1]); el.append(' ' + msg.slice(m[0].length)); }
    else el.textContent = msg;
    const body = document.getElementById('lookupLogBody');
    body.appendChild(el);
    body.scrollTop = body.scrollHeight;
  }

  async function lookupTags() {
    const title = document.getElementById('fTitle').value.trim();
    if (!title) {
      document.getElementById('fTitle').focus();
      document.getElementById('fTitle').style.borderColor = '#ef4444';
      setTimeout(() => document.getElementById('fTitle').style.borderColor = '', 1500);
      return;
    }
    openLookupLog();
    logLine(`:search: "${title}"`, 'info');
    logLine(':hourglass: Querying AniList & MangaUpdates…');
    const btn = document.getElementById('lookupTagsBtn');
    btn.disabled = true;
    try {
      const [aniRes, muRes] = await Promise.allSettled([
        searchAniListTags(title),
        searchMangaUpdatesTags(title),
      ]);
      const aniTags = aniRes.status === 'fulfilled' ? aniRes.value : [];
      const muTags  = muRes.status  === 'fulfilled' ? muRes.value  : [];
      if (aniRes.status === 'fulfilled')
        logLine(aniTags.length ? `:circle-check: AniList: ${aniTags.length} tags — ${aniTags.slice(0,5).join(', ')}${aniTags.length > 5 ? '…' : ''}` : ':triangle-alert: AniList: no match', aniTags.length ? 'ok' : 'err');
      else
        logLine(':circle-x: AniList: request failed', 'err');
      if (muRes.status === 'fulfilled')
        logLine(muTags.length ? `:circle-check: MangaUpdates: ${muTags.length} tags — ${muTags.slice(0,5).join(', ')}${muTags.length > 5 ? '…' : ''}` : ':triangle-alert: MangaUpdates: no match', muTags.length ? 'ok' : 'err');
      else
        logLine(':circle-x: MangaUpdates: request failed', 'err');
      const fresh = [...aniTags, ...muTags];
      if (fresh.length) {
        const existing = document.getElementById('fTags').value.split(',').map(t => t.trim()).filter(Boolean);
        const merged = [...new Set([...existing, ...fresh])];
        document.getElementById('fTags').value = merged.join(', ');
        renderTagsPreview();
        logLine(`:plus: Applied ${fresh.length} tags (${merged.length} total)`, 'ok');
        btn.disabled = false;
      } else {
        logLine(':triangle-alert: No tags found from either source', 'err');
        btn.disabled = false;
      }
    } catch (e) {
      logLine(':circle-x: Unexpected error: ' + e.message, 'err');
      btn.disabled = false;
    }
  }
