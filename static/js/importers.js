  // ── Import from MyAnimeList / AniList list exports ───────────────────────────
  // MyAnimeList and AniList ("Export your lists") both produce MAL-format XML, sometimes
  // gzipped. AniList's GraphQL list dump (MediaListCollection JSON) is accepted too.

  const MAL_STATUS = { reading: 'reading', 'plan to read': 'planning', completed: 'completed', 'on-hold': 'paused', dropped: 'dropped' };
  const ANILIST_LIST_STATUS = { CURRENT: 'reading', PLANNING: 'planning', COMPLETED: 'completed', DROPPED: 'dropped', PAUSED: 'paused', REPEATING: 'rereading' };

  async function readExportFile(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unpack .gz files. Unzip the export and import the .xml file.');
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Response(stream).text();
    }
    return new TextDecoder('utf-8').decode(buf);
  }

  function parseMalXml(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('That file is not valid XML.');
    const out = [];
    doc.querySelectorAll('manga').forEach(el => {
      const f = tag => (el.querySelector(tag)?.textContent || '').trim();
      const title = f('manga_title');
      if (!title) return;
      const chRead = Number(f('my_read_chapters')) || 0;
      const volRead = Number(f('my_read_volumes')) || 0;
      const malId = f('manga_mangadb_id');
      out.push({
        title,
        link: /^\d+$/.test(malId) ? `https://myanimelist.net/manga/${malId}` : '',
        malId: /^\d+$/.test(malId) ? Number(malId) : null,
        status: MAL_STATUS[f('my_status').toLowerCase()] || 'planning',
        progressType: chRead === 0 && volRead > 0 ? 'volumes' : 'chapters',
        chaptersRead: chRead, chaptersTotal: f('manga_chapters'),
        volumesRead: volRead, volumesTotal: f('manga_volumes'),
        notes: f('my_comments'),
      });
    });
    return out;
  }

  function parseAniListJson(text) {
    let data = JSON.parse(text);
    data = data?.data?.MediaListCollection ?? data?.MediaListCollection ?? data;
    const rows = Array.isArray(data) ? data : (data?.lists || []).flatMap(l => l.entries || []);
    const out = [];
    for (const r of rows) {
      const m = r.media || r;
      const t = m.title || {};
      const title = (t.english || t.romaji || t.native || '').trim();
      if (!title) continue;
      const vol = Number(r.progressVolumes) || 0;
      const ch = Number(r.progress) || 0;
      out.push({
        title,
        altTitles: [...new Set([t.romaji, t.native, t.english].map(x => (x || '').trim()).filter(x => x && x !== title))],
        link: m.siteUrl || (m.id ? `https://anilist.co/manga/${m.id}` : ''),
        thumb: m.coverImage?.large || m.coverImage?.medium || '',
        anilistId: m.id || null,
        malId: m.idMal || null,
        pubStatus: mapAniListStatus(m.status),
        status: ANILIST_LIST_STATUS[r.status] || 'planning',
        progressType: ch === 0 && vol > 0 ? 'volumes' : 'chapters',
        chaptersRead: ch, chaptersTotal: m.chapters,
        volumesRead: vol, volumesTotal: m.volumes,
        notes: r.notes || '',
      });
    }
    return out;
  }

  function parseListExport(text) {
    const head = text.trimStart()[0];
    if (head === '<') return parseMalXml(text);
    if (head === '{' || head === '[') return parseAniListJson(text);
    throw new Error('Unrecognised file. Expected a MyAnimeList / AniList XML export or an AniList JSON list.');
  }

  async function importListExport(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    openLookupLog();
    logLine(`:folder-open: Reading ${file.name}…`, 'info');
    try {
      const candidates = parseListExport(await readExportFile(file));
      if (!candidates.length) throw new Error('No manga entries found in that file.');
      const idx = dupIndex();
      const fresh = [];
      let dupes = 0;
      for (const c of candidates) {
        if (findDuplicate(c, null, idx)) { dupes++; continue; }
        const entry = sanitizeEntry({
          ...c,
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + fresh.length.toString(36),
          dateAdded: Date.now(),
          updatedAt: Date.now(),
        });
        if (!entry) continue;
        fresh.push(entry);
        idx.add(entry); // also catches duplicates inside the file itself
      }
      if (!fresh.length) { logLine(`:info: Nothing to import: all ${dupes} entries already exist.`, 'info'); return; }
      if (!await askConfirm(`Import ${fresh.length} new entr${fresh.length === 1 ? 'y' : 'ies'} from ${file.name}?\n${dupes} duplicate${dupes === 1 ? '' : 's'} will be skipped.`, { title: 'Import entries', confirmLabel: 'Import' })) {
        logLine('Import cancelled.', 'info');
        return;
      }
      const restoreId = await takeRestorePoint('Before importing ' + file.name);
      entries.push(...fresh);
      save();
      renderEntries();
      if (settings.cacheImages && typeof backfillImageCache === 'function') backfillImageCache();
      logLine(`:circle-check: Imported ${fresh.length} entr${fresh.length === 1 ? 'y' : 'ies'}, skipped ${dupes} duplicate${dupes === 1 ? '' : 's'}.`, 'ok');
      offerUndo(restoreId, `Imported ${fresh.length} entr${fresh.length === 1 ? 'y' : 'ies'} from ${file.name}.`);
      if (fresh.some(e => !e.anilistId && !e.muId)) logLine('Tip: pull info from AniList or MangaUpdates on an entry to add covers, tags and ids.', 'info');
    } catch (e) {
      logLine(':circle-x: ' + e.message, 'err');
    }
  }
