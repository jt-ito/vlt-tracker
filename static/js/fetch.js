  // ── Fetch-mode cache ─────────────────────────────────────────────────────
  // Remembers which approach (proxy / cf) worked per hostname so
  // repeat visits to the same site skip the waterfall entirely. 30-min TTL.
  const _fetchModeCache = new Map();
  const _FETCH_CACHE_TTL = 30 * 60 * 1000;
  function _cacheFetchMode(url, mode) {
    try { _fetchModeCache.set(new URL(url).hostname, { mode, ts: Date.now() }); } catch (_) {}
  }
  function _getCachedFetchMode(url) {
    try {
      const e = _fetchModeCache.get(new URL(url).hostname);
      if (!e || Date.now() - e.ts > _FETCH_CACHE_TTL) return null;
      return e.mode;
    } catch (_) { return null; }
  }

  function isLoginPage(html) {
    if (!html || typeof html !== 'string') return false;
    return html.includes('<title>VLT Tracker — Login</title>') ||
           html.includes('id="login-form"') ||
           (html.includes('VLT Tracker') && html.includes('/api/auth/login'));
  }

  // ── Server proxy ──────────────────────────────────────────────────────────
  // Page fetches go through /api/proxy: the browser can't read cross-origin pages itself
  // (CORS + CSP), and the server adds SSRF protection and the HCDN challenge solver.
  async function fetchViaServerProxy(u) {
    const r = await fetch('/api/proxy?url=' + encodeURIComponent(u), { signal: AbortSignal.timeout(12000) });
    if (r.status === 401) {
      const err = new Error('Session expired. Please log in again.');
      err.unauthenticated = true;
      throw err;
    }
    const text = await r.text();
    if (isLoginPage(text)) {
      const err = new Error('Session expired. Please log in again.');
      err.unauthenticated = true;
      throw err;
    }
    if (r.headers.get('X-Cloudflare-Detected') === '1' || isCloudflarePage(text)) {
      const err = new Error('Cloudflare challenge detected');
      err.cfDetected = true;
      throw err;
    }
    if (!r.ok) throw new Error('server proxy ' + r.status);
    return text;
  }

  async function fetchViaProxy(rawUrl, statusText) {
    statusText.textContent = 'Fetching via server proxy…';
    try {
      const html = await Promise.race([
        fetchViaServerProxy(rawUrl),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000)),
      ]);
      _cacheFetchMode(rawUrl, 'proxy');
      return html;
    } catch (e) {
      if (e.unauthenticated || e.cfDetected) throw e;
      throw new Error(`Server proxy failed (${e.message}).`);
    }
  }

  function parseHtmlMeta(html) {
    if (isLoginPage(html)) {
      const err = new Error('Session expired. Please log in again.');
      err.unauthenticated = true;
      throw err;
    }
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const getMeta = (...props) => {
      for (const p of props) {
        const v = (
          doc.querySelector(`meta[property="${p}"]`)?.getAttribute('content') ||
          doc.querySelector(`meta[name="${p}"]`)?.getAttribute('content') || ''
        ).trim();
        if (v) return v;
      }
      return '';
    };
    const cleanStr = s => (s || '').replace(/\s+/g, ' ').trim();
    const validAuthor = s => s && /\S/.test(s) && s.length > 1 && s.length < 120;

    // Prefer span.pretty for sites like nhentai where h1 has [Artist] prefix
    let title = cleanStr(doc.querySelector('span.pretty')?.textContent)
      || cleanStr(doc.querySelector('h1#gallery-brand a')?.textContent)  // hitomi.la
      || cleanStr(doc.querySelector('#info-block #info h1')?.textContent)  // hentaikisu.com
      || (doc.title.endsWith('- HDW') || doc.title.includes('HDW') ? cleanStr(doc.querySelector('.post-title h1')?.textContent) : '') // hentaidoujinworld
      || getMeta('og:title', 'twitter:title')  // server-set, page-specific — preferred over DOM scraping (avoids trending-section h1s on Madara/WordPress sites)
      || cleanStr(doc.querySelector('article .post-title h1')?.textContent)  // Madara theme fallback
      || cleanStr(doc.querySelector('.post-title h1, .post-title')?.textContent)
      || doc.title || '';
    // If the title is pipe-separated, pick based on language setting
    title = pickTitle(title);
    // Strip trailing site-name suffix ("Title - Site Name", "Title | Site").
    // Require space on both sides of bare dash so we don't match hyphens inside words
    // (e.g. the old regex would match "-Hentai" in "E-Hentai Galleries" and leave "- E" dangling).
    title = title.replace(/\s+[-\u2013\u2014]\s+.{1,35}$|\s*[|\u2014]\s*.{1,35}$/, '').trim();
    // Guard against login page title after suffix stripping
    if (title === 'VLT Tracker' || title === 'VLT Tracker — Login') {
      const err = new Error('Session expired. Please log in again.');
      err.unauthenticated = true;
      throw err;
    }
    // Strip known site-name suffixes
    const TITLE_STRIP_SUFFIXES = [
      '- Free Hentai Comics Online',
    ];
    for (const suffix of TITLE_STRIP_SUFFIXES) {
      if (title.endsWith(suffix)) { title = title.slice(0, -suffix.length).trim(); break; }
    }
    // Strip freestanding translation notes anywhere in the title
    title = title.replace(/\s*\btranslated in english\b\s*/gi, ' ')
                 .replace(/\s*\bMTL\b/g, ' ').trim();
    // Extract author from title brackets — ONLY a bracket at the very START is used as the
    // author candidate (e.g. "[Stormfeder] 7TH Heaven"). End brackets are stripped unconditionally
    // because they are typically labels ([English], [Digital]) or uploader tags ([Xzosk]),
    // which are indistinguishable from real author names without a leading bracket for reference.
    let titleBracketAuthor = '';
    const _startBracket = title.match(/^\s*\[([^\]]+)\]/);
    if (_startBracket) {
      const candidate = _startBracket[1].trim();
      if (validAuthor(candidate)) titleBracketAuthor = candidate;
    }
    // Strip every [...] from the title (start and end)
    title = title.replace(/\s*\[([^\]]+)\]\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
    // Strip trailing parentheticals — in doujin/fan-site titles these are always metadata
    // (e.g. "(COMIC Kairakuten 2019-04)", "(C89)", "(Anthology)"). Mainstream titles use
    // dedicated handlers (MangaDex, AniList) that never reach this code path.
    title = title.replace(/(\s*\([^)]+\))+$/, '').trim();
    let image = getMeta('og:image', 'twitter:image');
    // Prefer actual poster over banners (e.g. on atsu.moe banners are listed before posters in og:image)
    const _atsuPoster = doc.querySelector('meta[property="og:image"][content*="/posters/"]')?.getAttribute('content');
    if (_atsuPoster) image = _atsuPoster;
    // Prefer actual thumbnail over low-quality opengraph variant.
    // niyaniya.moe (and nozomi.la) serve `nozomi.erocdn.net/opengraph/…` as og:image
    // but a full-resolution thumbnail is available in the cover <img> element.
    const _nozomiThumb = doc.querySelector('img[src*="nozomi.erocdn.net/thumbnail"], img[src*="erocdn.net/thumbnail"]');
    if (_nozomiThumb) { const _s = _nozomiThumb.getAttribute('src') || ''; if (_s) image = _s; }
    if (image && /cdn\.atsu\.moe/i.test(image) && !image.startsWith('/api/proxy-img')) {
      image = `/api/proxy-img?url=${encodeURIComponent(image)}`;
    }
    const description = getMeta('og:description', 'twitter:description', 'description');

    let author = '';

    // 1. Meta tags
    for (const p of ['author', 'book:author', 'article:author', 'og:author']) {
      const v = (doc.querySelector(`meta[property="${p}"]`)?.getAttribute('content') ||
                 doc.querySelector(`meta[name="${p}"]`)?.getAttribute('content') || '').trim();
      if (validAuthor(v)) { author = v; break; }
    }

    // 2. JSON-LD structured data
    if (!author) {
      for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const objs = [].concat(JSON.parse(script.textContent));
          for (const obj of objs) {
            const a = obj.author;
            if (!a) continue;
            const name = typeof a === 'string' ? a
              : Array.isArray(a) ? (a[0]?.name || a[0])
              : a.name;
            const v = cleanStr(name);
            if (validAuthor(v)) { author = v; break; }
          }
        } catch(e) {}
        if (author) break;
      }
    }

    // 3. Schema.org itemprop
    if (!author) {
      const el = doc.querySelector('[itemprop="author"] [itemprop="name"], [itemprop="author"]');
      if (el) { const v = cleanStr(el.textContent); if (validAuthor(v)) author = v; }
    }

    // 4. Definition lists / table rows where a cell/dt contains "Author"
    if (!author) {
      for (const labelEl of doc.querySelectorAll('dt, th, td, b, strong')) {
        if (!/^authors?[\s:]*$/i.test(labelEl.textContent.trim())) continue;
        // dt → next dd
        if (labelEl.tagName === 'DT') {
          const dd = labelEl.nextElementSibling;
          if (dd && dd.tagName === 'DD') { const v = cleanStr(dd.textContent); if (validAuthor(v)) { author = v; break; } }
        }
        // th/td → next sibling cell in same row
        if (labelEl.tagName === 'TH' || labelEl.tagName === 'TD') {
          const next = labelEl.nextElementSibling;
          if (next) { const v = cleanStr(next.textContent); if (validAuthor(v)) { author = v; break; } }
        }
        // b/strong inside a td → parent td's next sibling
        const parentCell = labelEl.closest('td, th');
        if (parentCell) {
          const next = parentCell.nextElementSibling;
          if (next) { const v = cleanStr(next.textContent); if (validAuthor(v)) { author = v; break; } }
        }
        // Any element: try textContent of next sibling element
        const nextSib = labelEl.nextElementSibling;
        if (nextSib) { const v = cleanStr(nextSib.textContent); if (validAuthor(v)) { author = v; break; } }
      }
    }

    // 5. nhentai-style tag-containers: find one labelled "Artists:" or "Author:"
    if (!author) {
      for (const container of doc.querySelectorAll('.tag-container, .field-name, [class*="tag-container"]')) {
        const label = container.childNodes[0]?.textContent || container.querySelector('span:first-child, b, strong')?.textContent || '';
        if (!/^artists?:|^authors?:/i.test(label.trim())) continue;
        const nameEl = container.querySelector('span.name, a > span.name, a.tag span, a span, a.tag');
        if (nameEl) { const v = cleanStr(nameEl.textContent); if (validAuthor(v)) { author = v; break; } }
      }
    }

    // 6. Extract artist from h1/h2 span.before like "[Ponsuke] "
    if (!author) {
      const before = doc.querySelector('h1 span.before, h2 span.before');
      if (before) {
        const v = cleanStr(before.textContent).replace(/^\[|\]\s*$/g, '').trim();
        if (validAuthor(v)) author = v;
      }
    }

    // 6b. .artist-content link (porncomics18-style); skip placeholder "updating"
    if (!author) {
      const artistEl = doc.querySelector('.artist-content a');
      if (artistEl) {
        const v = cleanStr(artistEl.textContent);
        if (validAuthor(v) && v.toLowerCase() !== 'updating') author = v;
      }
    }

    // 6d. <p>Artists</p> + next-sibling <div> containing <a> tags (HentaiNexus-style)
    if (!author) {
      for (const p of doc.querySelectorAll('p')) {
        if (!/^artists?$|^authors?$/i.test(p.textContent.trim())) continue;
        const sib = p.nextElementSibling;
        if (!sib) continue;
        const a = sib.querySelector('a');
        if (a) { const v = cleanStr(a.textContent); if (validAuthor(v)) { author = v; break; } }
      }
    }

    // 6e. hitomi.la: h2#artists ul.comma-list li a
    if (!author) {
      const el = doc.querySelector('h2#artists ul.comma-list li a, h2#artists a');
      if (el) { const v = cleanStr(el.textContent); if (validAuthor(v)) author = v; }
    }

    // 6c. Fallback: use [Author] extracted from title
    if (!author && titleBracketAuthor) author = titleBracketAuthor;

    // 7. Links pointing to an /author/ or /artist/ path, or elements with "author" in class
    if (!author) {
      for (const sel of [
        'a[href*="/artist/"]', 'a[href*="/author/"]', 'a[href*="/author?"]',
        '[class*="author-name"]', '[class*="authorName"]',
        '[class*="manga-author"]', '[class*="comic-author"]',
        '[id*="author"]',
      ]) {
        const el = doc.querySelector(sel);
        if (!el) continue;
        const v = cleanStr(el.textContent);
        if (validAuthor(v)) { author = v; break; }
      }
    }

    // Extract tags from nhentai/doujin-style tag containers (e.g. "Tags: action, romance")
    const tags = [];
    for (const container of doc.querySelectorAll('.tag-container, [class*="tag-container"]')) {
      const labelText = (container.childNodes[0]?.textContent || '').trim();
      if (!/^tags?:/i.test(labelText)) continue;
      for (const nameEl of container.querySelectorAll('span.name')) {
        const t = cleanStr(nameEl.textContent);
        if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
      }
    }
    // Extract tags from .tags-content / .genres-content links (e.g. porncomics18-style)
    for (const container of doc.querySelectorAll('.tags-content, .genres-content')) {
      for (const a of container.querySelectorAll('a')) {
        const t = cleanStr(a.textContent);
        if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
      }
    }
    // Extract tags from <p>Tags</p> + next-sibling <div> containing <a> tags (HentaiNexus-style)
    for (const p of doc.querySelectorAll('p')) {
      if (!/^tags?$/i.test(p.textContent.trim())) continue;
      const sib = p.nextElementSibling;
      if (!sib) continue;
      for (const a of sib.querySelectorAll('a')) {
        const t = cleanStr(a.textContent);
        if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
      }
    }
    // hentaikisu.com: section#tags a[href^="/tag/"] (category/genre tags only; artist/series links have different href patterns)
    for (const a of doc.querySelectorAll('section#tags a[href^="/tag/"]')) {
      const t = cleanStr(a.textContent);
      if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
    }
    // hitomi.la: ul#tags li a  (strip trailing ♀/♂ gender glyphs)
    for (const a of doc.querySelectorAll('ul#tags li a')) {
      const t = cleanStr(a.textContent).replace(/\s*[\u2640\u2642]\s*$/, '').trim();
      if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
    }
    // niyaniya.moe (and nozomi-style sites): a[rel="tag"] with a .text-balance span inside
    for (const a of doc.querySelectorAll('a[rel="tag"]')) {
      const span = a.querySelector('[class*="text-balance"], span');
      if (!span) continue;
      const t = cleanStr(span.textContent).replace(/\s*[\u2640\u2642]\s*$/, '').trim();
      if (t && t.length < 60 && !tags.includes(t)) tags.push(t);
    }

    // Alt titles from JSON-LD alternateName / alternateNames
    const altTitles = [];
    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const objs = [].concat(JSON.parse(script.textContent));
        for (const obj of objs) {
          const alt = obj.alternateName || obj.alternateNames;
          if (!alt) continue;
          const alts = Array.isArray(alt) ? alt : [alt];
          for (const a of alts) {
            const v = cleanStr(a);
            if (v && v !== title && !altTitles.includes(v)) altTitles.push(v);
          }
        }
      } catch {}
    }

    let chaptersTotal = null;
    const _mangaPageMatch = html.match(/window\.mangaPage\s*=\s*(\{[\s\S]*?\});\s*(?:window\.|<\/script>)/);
    if (_mangaPageMatch) {
      try {
        const mp = JSON.parse(_mangaPageMatch[1]).mangaPage || {};
        const prefLang = settings.lang || 'en';
        const rawT = (prefLang === 'en' && mp.englishTitle) ? mp.englishTitle : (mp.title || mp.englishTitle || '');
        if (rawT) title = pickTitle(rawT);
        if (Array.isArray(mp.authors) && mp.authors.length) {
          const names = mp.authors.map(a => (a.name || '').trim()).filter(Boolean);
          if (names.length) author = [...new Set(names)].join(', ');
        }
        if (mp.synopsis && !description) description = mp.synopsis;
        if (Array.isArray(mp.otherNames)) {
          for (const on of mp.otherNames) {
            const v = cleanStr(on);
            if (v && v !== title && !altTitles.includes(v)) altTitles.push(v);
          }
        }
        if (mp.englishTitle && mp.englishTitle !== title && !altTitles.includes(mp.englishTitle)) {
          altTitles.push(mp.englishTitle);
        }
        const gNames = (mp.genres || []).map(g => cleanStr(g.name)).filter(Boolean);
        const tNames = (mp.tags || []).map(t => cleanStr(t.name)).filter(Boolean);
        for (const t of [...gNames, ...tNames]) {
          if (t && !tags.includes(t)) tags.push(t);
        }
        const p = mp.poster || {};
        const rel = (p.largeImage || p.mediumImage || p.image || '').replace(/\.avif$/i, '.webp');
        if (rel) {
          const cdn = rel.startsWith('http') ? rel : `https://cdn.atsu.moe/static/${rel.replace(/^\/+/, '')}`;
          image = `/api/proxy-img?url=${encodeURIComponent(cdn)}`;
        }
        if (mp.totalChapterCount != null) {
          chaptersTotal = mp.totalChapterCount;
        } else if (Array.isArray(mp.chapters)) {
          chaptersTotal = mp.chapters.length;
        }
      } catch (_) {}
    }

    return { title, image, description, author, tags, altTitles, chaptersTotal };
  }
