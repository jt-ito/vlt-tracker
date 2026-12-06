  // ── Import Modal ──
  function openImportModal() {
    document.getElementById('importUrl').value = '';
    document.getElementById('importStatus').classList.add('hidden');
    document.getElementById('importResult').classList.add('hidden');
    document.getElementById('importDupe').classList.add('hidden');
    document.getElementById('cfDetectNotice').classList.add('hidden');
    const btn = document.getElementById('importFetchBtn');
    btn.textContent = 'Fetch & Continue';
    btn.disabled = false;
    btn.onclick = scrapeUrl;
    document.getElementById('importBackdrop').classList.remove('hidden');
    document.getElementById('importUrl').focus();
  }
  function closeImportModal() {
    closeCfPanel();
    document.getElementById('importBackdrop').classList.add('hidden');
  }
  function importBackdropClick(e) {
    if (e.target === document.getElementById('importBackdrop') && _backdropMousedownTarget === e.target) closeImportModal();
  }

  // ── Scraper ──
  // ── Known-site API handlers ──────────────────────────────────────────────
  // These hit official public APIs so Cloudflare is never in the picture.

  async function tryHitomi(url) {
    if (!/hitomi\.la/i.test(url)) return null;
    const m = url.match(/(\d+)\.html/i);
    if (!m) return null;
    const id = m[1];

    // Primary: server-side endpoint uses Node https.request with servername:''
    // to bypass hitomi.la's SNI blocking on ltn.gold-usergeneratedcontent.net.
    let info = null;
    try {
      const res = await fetch(`/api/hitomi/${id}`, { signal: AbortSignal.timeout(20000) });
      if (res.status === 401) {
        const e = new Error('Session expired. Please log in again.');
        e.unauthenticated = true;
        throw e;
      }
      if (res.status === 404) {
        const e = new Error('Gallery not found (404)');
        e.notFound = true;
        throw e;
      }
      if (res.ok) info = await res.json();
    } catch (e) {
      if (e.notFound || e.unauthenticated) throw e;
    }

    // Fallback: direct fetch for Electron (Chromium may handle SNI differently)
    if (!info) {
      try {
        const apiUrl = `https://ltn.gold-usergeneratedcontent.net/galleries/${id}.js`;
        const res = await fetch(apiUrl, {
          signal: AbortSignal.timeout(12000),
          headers: { Referer: 'https://hitomi.la/' },
        });
        if (res.ok) {
          const raw = await res.text();
          try { info = JSON.parse(raw.slice(18)); } catch (_) {}
        }
      } catch (_) {}
    }

    if (!info) return null;

    // Server response is already normalised ({ title, author, tags, altTitles, image, _hitomi })
    // Raw galleryinfo has artists[], tags[], files[] — needs manual extraction.
    if (info._hitomi) {
      if (!info.title) return null;
      return { title: pickTitle(info.title), author: info.author || '', image: info.image || '',
               description: '', tags: info.tags || [], altTitles: info.altTitles || [], url };
    }

    // ── Electron fallback: raw galleryinfo object below ──
    const rawTitle = info.title || info.japanese_title || '';
    if (!rawTitle) return null;
    const title = pickTitle(rawTitle);
    if (!title) return null;

    const altSet = new Set();
    if (info.title && info.title !== title) altSet.add(info.title);
    if (info.japanese_title && info.japanese_title !== title) altSet.add(info.japanese_title);
    rawTitle.split(/[|｜]/).map(s => s.trim()).filter(s => s && s !== title).forEach(s => altSet.add(s));
    const altTitles = [...altSet];

    const author = (info.artists || [])
      .map(a => (a.artist || a.name || '').replace(/_/g, ' ').trim())
      .filter(Boolean).join(', ');

    const tags = (info.tags || [])
      .map(t => (t.tag || t.name || '').replace(/_/g, ' ').trim())
      .filter(Boolean);

    // image may already be a /api/proxy-img URL (from server response),
    // or we build it from the raw galleryinfo hash (Electron fallback path)
    let image = info.image || '';
    if (!image) {
      try {
        const hash = info.files?.[0]?.hash || '';
        if (hash) {
          const b = hash.slice(-3);
          const cdnUrl = `https://tn.gold-usergeneratedcontent.net/webpsmalltn/${b.slice(-1)}/${b.slice(-3, -1)}/${hash}.webp`;
          image = `/api/proxy-img?url=${encodeURIComponent(cdnUrl)}`;
        }
      } catch (_) {}
    }

    return { title, author, image, description: '', tags, altTitles, url };
  }

  async function tryMangaDex(url) {
    // Match /title/<uuid> or /manga/<uuid>
    const m = url.match(/mangadex\.org\/(?:title|manga)\/([\w-]{36})/i);
    if (!m) return null;
    const id = m[1];
    const apiUrl = `https://api.mangadex.org/manga/${id}?includes[]=cover_art&includes[]=author&includes[]=artist`;

    // Try direct fetch first (Electron — no CORS); fall back to local server proxy (web/Docker).
    let json;
    try {
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(10000) });
      if (res.ok) json = await res.json();
    } catch (_) {}
    if (!json) {
      try {
        const res = await fetch('/api/proxy?url=' + encodeURIComponent(apiUrl),
          { signal: AbortSignal.timeout(12000) });
        if (res.status === 401) {
          const e = new Error('Session expired. Please log in again.');
          e.unauthenticated = true;
          throw e;
        }
        if (res.ok) json = JSON.parse(await res.text());
      } catch (e) {
        if (e.unauthenticated) throw e;
      }
    }
    if (!json?.data) throw new Error('MangaDex: no data');

    const data = json.data;
    const attrs = data.attributes;
    // Pick title by language preference
    const langMap = { 'en': 'en', 'ja-ro': 'ja-ro', 'ja': 'ja', 'zh': 'zh', 'ko': 'ko', 'original': null };
    const prefLang = langMap[settings.lang] || 'en';
    
    const getTitleByLang = (lang) => {
      if (!lang) return null;
      if (attrs.title && attrs.title[lang]) return attrs.title[lang];
      if (attrs.altTitles && Array.isArray(attrs.altTitles)) {
        const alt = attrs.altTitles.find(t => t[lang]);
        if (alt) return alt[lang];
      }
      return null;
    };

    const rawTitle = getTitleByLang(prefLang)
      || getTitleByLang('en')
      || getTitleByLang('ja-ro')
      || Object.values(attrs.title || {})[0] || '';
    const title = pickTitle(rawTitle);
    const authorRel = data.relationships.find(r => r.type === 'author');
    const author = authorRel?.attributes?.name || '';
    // Cover — proxy through /api/proxy-img so the server sends Referer: https://mangadex.org/
    // (MangaDex CDN blocks direct browser loads that lack the correct referer)
    const coverRel = data.relationships.find(r => r.type === 'cover_art');
    let image = '';
    if (coverRel?.attributes?.fileName) {
      const coverSrc = `https://uploads.mangadex.org/covers/${id}/${coverRel.attributes.fileName}.512.jpg`;
      image = `/api/proxy-img?url=${encodeURIComponent(coverSrc)}`;
    }
    const desc = attrs.description?.en || Object.values(attrs.description || {})[0] || '';
    const tags = (attrs.tags || []).map(t => t.attributes?.name?.en || Object.values(t.attributes?.name || {})[0] || '').filter(Boolean);
    // Alt titles: pipe-split discards + other language variants from attrs.title + attrs.altTitles
    const pipeParts = rawTitle.split(/[|｜]/).map(s => s.trim()).filter(Boolean);
    const pipeAlts = pipeParts.length > 1 ? pipeParts.filter(p => p !== title) : [];
    const titleVariants = Object.values(attrs.title || {}).map(t => t.trim()).filter(t => t && t !== title && t !== rawTitle);
    const altTitles = [...new Set([
      ...pipeAlts,
      ...titleVariants,
      ...(attrs.altTitles || []).flatMap(obj => Object.values(obj)).map(t => t.trim()).filter(t => t && t !== title),
    ])].slice(0, 20);
    return { title, author, image, description: desc, tags, altTitles, url };
  }

  // Gallery pages on this site have no social-meta tags, so read the page markup directly.
  async function tryHentaiFC(url) {
    const m = url.match(/^https?:\/\/(?:www\.)?hentaifc\.com\/e\/(\d+)/i);
    if (!m) return null;
    const pageUrl = `https://hentaifc.com/e/${m[1]}`;
    const html = await fetchViaServerProxy(pageUrl);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = (doc.querySelector('#single_book h1.heading')?.textContent || '').trim();
    if (!title) throw new Error('Gallery page not recognised');
    const author = [...doc.querySelectorAll('#single_book .authors a.author')].map(a => a.textContent.trim()).filter(Boolean).join(', ');
    const tags = [...doc.querySelectorAll('#single_book .genres a[href*="/tag/"]')].map(a => a.textContent.trim()).filter(Boolean);
    const first = doc.querySelector('#single_book .thumbs img[data-src]')?.getAttribute('data-src') || '';
    const image = /^https:\/\//i.test(first) ? `/api/proxy-img?url=${encodeURIComponent(first)}` : '';
    // A gallery is one self-contained release
    return { title, author, image, description: '', tags, altTitles: [], chaptersTotal: 1, url: pageUrl };
  }

  async function tryNH(url) {
    // Match nhentai.net/g/<id>
    const m = url.match(/nhentai\.net\/g\/(\d+)/i);
    if (!m) return null;
    const id = m[1];

    // 1. Server-side endpoint: calls nhentai v2 API with the user's stored API key.
    //    Returns pre-normalised data directly.
    //    Returns 401 if no key saved, or network error in Electron — fall through.
    try {
      const res = await fetch(`/api/nh/${id}`, { signal: AbortSignal.timeout(20000) });
      if (res.status === 401) {
        const errJson = await res.json().catch(() => ({}));
        if (errJson.sessionExpired) {
          const e = new Error('Session expired. Please log in again.');
          e.unauthenticated = true;
          throw e;
        }
      }
      if (res.status === 404) {
        const e = new Error('Gallery not found (404)');
        e.notFound = true;
        throw e;
      }
      if (res.ok) {
        const data = await res.json();
        if (data._v2 && data.title) {
          const pickedTitle = pickTitle(data.title);
          const pipeParts = data.title.split(/[|｜]/).map(s => s.trim()).filter(Boolean);
          const pipeAlts = pipeParts.length > 1 ? pipeParts.filter(p => p !== pickedTitle) : [];
          const baseAlts = (data.altTitles || []).flatMap(a => a.split(/[|｜]/)).map(s => s.trim()).filter(a => a && a !== pickedTitle);
          const altTitles = [...new Set([...pipeAlts, ...baseAlts])];
          return {
            title: pickedTitle, author: data.author || '', image: data.image || '',
            description: '', tags: data.tags || [], altTitles, url,
          };
        }
      }
    } catch (e) {
      if (e.notFound || e.unauthenticated) throw e;
    }

    // 2. Direct fetch (Electron — no CORS; may work if IP not CF-blocked)
    let json;
    try {
      const res = await fetch(`https://nhentai.net/api/gallery/${id}`,
        { signal: AbortSignal.timeout(7000) });
      if (res.ok) {
        const text = await res.text();
        if (!isCloudflarePage(text)) json = JSON.parse(text);
      }
    } catch (_) {}

    // 3. Generic server proxy fallback
    if (!json) {
      try {
        const res = await fetch('/api/proxy?url=' + encodeURIComponent(`https://nhentai.net/api/gallery/${id}`),
          { signal: AbortSignal.timeout(10000) });
        if (res.status === 401) {
          const e = new Error('Session expired. Please log in again.');
          e.unauthenticated = true;
          throw e;
        }
        if (res.ok) {
          const text = await res.text();
          if (!isCloudflarePage(text)) json = JSON.parse(text);
        }
      } catch (e) {
        if (e.unauthenticated) throw e;
      }
    }
    if (!json?.id) return null;

    // Parse old v1 response format
    const extMap = { j: 'jpg', p: 'png', g: 'gif' };
    const coverExt = extMap[json.images?.cover?.t] || 'jpg';
    const image = json.media_id
      ? `https://t.nhentai.net/galleries/${json.media_id}/cover.${coverExt}`
      : '';
    const rawTitle = json.title?.pretty || json.title?.english || json.title?.japanese || '';
    const title = pickTitle(rawTitle);
    const author = (json.tags || []).filter(t => t.type === 'artist').map(t => t.name).join(', ');
    const tags = (json.tags || []).filter(t => t.type === 'tag').map(t => t.name);
    const allTitles = [json.title?.english, json.title?.japanese, json.title?.pretty].filter(Boolean);
    const pipeParts = rawTitle.split(/[|｜]/).map(s => s.trim()).filter(Boolean);
    const altTitles = [...new Set([
      ...pipeParts.filter(p => p !== title),
      ...allTitles.flatMap(t => t.split(/[|｜]/)).map(s => s.trim()).filter(t => t && t !== title && t !== rawTitle),
    ])];
    return { title, author, image, description: '', tags, altTitles, url };
  }

  async function tryAniList(url) {
    // anilist.co/manga/<id>
    const m = url.match(/anilist\.co\/manga\/(\d+)/i);
    if (!m) return null;
    const id = parseInt(m[1]);
    const query = `query($id:Int){Media(id:$id,type:MANGA){title{romaji english}coverImage{large}staff(perPage:3){nodes{name{full}}}description(asHtml:false)genres tags{name rank}}}`;
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables: { id } }),
    });
    if (!res.ok) throw new Error('AniList API error ' + res.status);
    const json = await res.json();
    const media = json.data?.Media;
    if (!media) throw new Error('AniList: no results');
    // Pick title by language setting
    const title = (settings.lang === 'ja' || settings.lang === 'ja-ro')
      ? (media.title.romaji || media.title.english || '')
      : (media.title.english || media.title.romaji || '');
    const author = media.staff?.nodes?.[0]?.name?.full || '';
    const image = media.coverImage?.large || '';
    const description = media.description?.replace(/<[^>]*>/g, '') || '';
    const tags = [
      ...(media.genres || []),
      ...(media.tags || []).slice().sort((a,b) => (b.rank||0) - (a.rank||0)).filter(t => t.rank >= 60).map(t => t.name),
    ];
    // Alt titles — the titles not chosen as main
    const allTitles = [media.title.romaji, media.title.english, media.title.native].filter(Boolean);
    const altTitles = allTitles.filter(t => t !== title).filter((t, i, arr) => arr.indexOf(t) === i);
    return { title, author, image, description, tags, altTitles, url };
  }

  async function tryAtsu(url) {
    // Match atsu.moe/(?:manga|read)/<id>
    const m = url.match(/atsu\.moe\/(?:manga|read)\/([a-zA-Z0-9_-]+)/i);
    if (!m) return null;
    const id = m[1];

    // 1. Try server-side endpoint first (/api/atsu/:id)
    let info = null;
    try {
      const res = await fetch(`/api/atsu/${id}`, { signal: AbortSignal.timeout(15000) });
      if (res.status === 401) { const e = new Error('Session expired. Please log in again.'); e.unauthenticated = true; throw e; }
      if (res.status === 404) { const e = new Error('Manga not found on atsu.moe'); e.notFound = true; throw e; }
      if (res.ok) info = await res.json();
    } catch (e) {
      if (e.notFound || e.unauthenticated) throw e;
    }

    // 2. Standalone fallback (Electron with no server running or client-side fetch)
    if (!info) {
      let html = '';
      const atsuUrl = `https://atsu.moe/manga/${id}`;
      try {
        const resp = await fetch(atsuUrl, { signal: AbortSignal.timeout(10000) });
        if (resp.ok) html = await resp.text();
      } catch (_) {}
      if (!html) {
        try {
          const resp = await fetch('/api/proxy?url=' + encodeURIComponent(atsuUrl), { signal: AbortSignal.timeout(12000) });
          if (resp.status === 401) { const e = new Error('Session expired. Please log in again.'); e.unauthenticated = true; throw e; }
          if (resp.ok) html = await resp.text();
        } catch (e) {
          if (e.unauthenticated) throw e;
        }
      }

      if (html) {
        const pageMatch = html.match(/window\.mangaPage\s*=\s*(\{[\s\S]*?\});\s*(?:window\.|<\/script>)/);
        if (pageMatch) {
          try {
            const data = JSON.parse(pageMatch[1]).mangaPage || {};
            const prefLang = settings.lang || 'en';
            const rawTitle = (prefLang === 'en' && data.englishTitle) ? data.englishTitle : (data.title || data.englishTitle || '');
            const title = pickTitle(rawTitle);
            const authorNames = (data.authors || []).map(a => (a.name || '').trim()).filter(Boolean);
            const author = [...new Set(authorNames)].join(', ');
            const genres = (data.genres || []).map(g => (g.name || '').trim()).filter(Boolean);
            const tagsList = (data.tags || []).map(t => (t.name || '').trim()).filter(Boolean);
            const tags = [...new Set([...genres, ...tagsList])];
            const otherNames = (data.otherNames || []).map(t => (t || '').trim()).filter(Boolean);
            const altSet = new Set(otherNames);
            if (data.englishTitle && data.englishTitle.trim() !== title) altSet.add(data.englishTitle.trim());
            if (data.title && data.title.trim() !== title) altSet.add(data.title.trim());
            const altTitles = [...altSet].filter(t => t !== title).slice(0, 25);

            const p = data.poster || {};
            const relPoster = (p.largeImage || p.mediumImage || p.image || '').replace(/\.avif$/i, '.webp');
            let image = '';
            if (relPoster) {
              const cdnUrl = relPoster.startsWith('http')
                ? relPoster
                : `https://cdn.atsu.moe/static/${relPoster.replace(/^\/+/, '')}`;
              image = `/api/proxy-img?url=${encodeURIComponent(cdnUrl)}`;
            }
            const description = data.synopsis || '';
            const chaptersTotal = data.totalChapterCount != null
              ? data.totalChapterCount
              : (Array.isArray(data.chapters) ? data.chapters.length : null);
            info = { title, author, image, description, tags, altTitles, chaptersTotal, url: atsuUrl, _atsu: true };
          } catch (_) {}
        }
      }
    }

    if (!info) return null;

    let image = info.image || '';
    return {
      title: info.title || '',
      author: info.author || '',
      image,
      description: info.description || '',
      tags: info.tags || [],
      altTitles: info.altTitles || [],
      chaptersTotal: info.chaptersTotal || null,
      url: info.url || url,
    };
  }

  async function searchAniListTags(title) {
    if (!title || !title.trim()) return [];
    try {
      const query = `query($s:String){Media(search:$s,type:MANGA,sort:SEARCH_MATCH){genres tags{name rank}}}`;
      const res = await Promise.race([
        fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query, variables: { s: title.trim() } }),
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
      ]);
      if (!res.ok) return [];
      const json = await res.json();
      const media = json.data?.Media;
      if (!media) return [];
      return [
        ...(media.genres || []),
        ...(media.tags || []).slice().sort((a, b) => (b.rank || 0) - (a.rank || 0)).filter(t => t.rank >= 60).map(t => t.name),
      ];
    } catch(e) { return []; }
  }

  async function fetchMangaUpdatesSearch(searchTitle) {
    try {
      const r = await fetch(`/api/mangaupdates/search?q=${encodeURIComponent(searchTitle)}`, {
        headers: { Accept: 'application/json' },
      });
      if (r.ok) return r;
    } catch (_) {}
    return fetch('https://api.mangaupdates.com/v1/series/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ search: searchTitle, perpage: 1 }),
    });
  }

  async function fetchMangaUpdatesCategories(seriesId) {
    try {
      const r = await fetch(`/api/mangaupdates/series/${encodeURIComponent(seriesId)}/categories`, {
        headers: { Accept: 'application/json' },
      });
      if (r.ok) return r;
    } catch (_) {}
    return fetch(`https://api.mangaupdates.com/v1/series/${encodeURIComponent(seriesId)}/categories`, {
      headers: { Accept: 'application/json' },
    });
  }

  async function searchMangaUpdatesTags(title) {
    if (!title || !title.trim()) return [];
    try {
      const res = await Promise.race([
        fetchMangaUpdatesSearch(title.trim()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
      ]);
      if (!res.ok) return [];
      const json = await res.json();
      const record = json.results?.[0]?.record;
      if (!record) return [];
      const genres = (record.genres || []).map(g => g.genre).filter(Boolean);
      const seriesId = record.series_id;
      if (!seriesId) return genres;
      try {
        const catRes = await Promise.race([
          fetchMangaUpdatesCategories(seriesId),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
        ]);
        if (catRes.ok) {
          const catJson = await catRes.json();
          const cats = (catJson.categories || [])
            .sort((a, b) => (b.votes_plus || 0) - (a.votes_plus || 0))
            .slice(0, 12)
            .map(c => c.category)
            .filter(Boolean);
          return [...new Set([...genres, ...cats])];
        }
      } catch(e) {}
      return genres;
    } catch(e) { return []; }
  }
