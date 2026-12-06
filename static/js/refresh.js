  // ── Refresh chapter / volume totals, publication status and the latest chapter ──
  // Uses the AniList / MangaUpdates ids stored on an entry. Your own read progress is never
  // touched (neither service exposes it without logging in to your account).

  const PUB_LABELS = { releasing: 'Ongoing', finished: 'Finished', hiatus: 'Hiatus', cancelled: 'Cancelled', upcoming: 'Upcoming' };
  const AUTO_CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
  let _progressSyncRunning = false;

  function mapAniListStatus(s) {
    return { RELEASING: 'releasing', FINISHED: 'finished', HIATUS: 'hiatus', CANCELLED: 'cancelled', NOT_YET_RELEASED: 'upcoming' }[s] || null;
  }

  // MangaUpdates reports e.g. "12 Volumes (Complete)" / "Ongoing" / "On Hiatus" plus a `completed` flag.
  function mapMuStatus(series) {
    const t = String(series?.status || '');
    if (/hiatus/i.test(t)) return 'hiatus';
    if (/cancel|discontinu/i.test(t)) return 'cancelled';
    if (series?.completed || /\(complete/i.test(t)) return 'finished';
    if (/ongoing/i.test(t)) return 'releasing';
    return null;
  }

  async function fetchAniListMedia(ids) {
    const query = 'query($ids:[Int]){Page(perPage:50){media(id_in:$ids,type:MANGA){id idMal chapters volumes status}}}';
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables: { ids } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error('AniList HTTP ' + res.status);
    const json = await res.json();
    return new Map((json.data?.Page?.media || []).map(m => [m.id, m]));
  }

  async function fetchMuSeries(id) {
    const r = await fetch('/api/mangaupdates/series/' + encodeURIComponent(id), { signal: AbortSignal.timeout(10000) });
    if (r.status === 401) { const e = new Error('Session expired. Please log in again.'); e.unauthenticated = true; throw e; }
    if (!r.ok) throw new Error('MangaUpdates HTTP ' + r.status);
    return r.json();
  }

  const positiveInt = n => (Number.isFinite(Number(n)) && Number(n) >= 1 && Number(n) < 1000000) ? Math.floor(Number(n)) : null;

  // media: AniList media (or undefined), series: MangaUpdates series (or undefined)
  function remoteInfo(media, series) {
    const muVolumes = String(series?.status || '').match(/(\d+)\s*Volumes?/i);
    const chapters = positiveInt(media?.chapters) ?? positiveInt(series?.latest_chapter);
    return {
      chaptersTotal: chapters,
      latestChapter: positiveInt(series?.latest_chapter) ?? positiveInt(media?.chapters),
      volumesTotal: positiveInt(media?.volumes) ?? positiveInt(muVolumes?.[1]),
      pubStatus: mapAniListStatus(media?.status) || mapMuStatus(series),
      malId: positiveInt(media?.idMal),
    };
  }

  // Returns human-readable change descriptions; touches only fields the remote value is known for.
  function applyRemoteInfo(entry, info) {
    const changes = [];
    if (info.chaptersTotal && info.chaptersTotal !== entry.chaptersTotal) {
      changes.push(`chapters ${entry.chaptersTotal ?? '?'} → ${info.chaptersTotal}`);
      entry.chaptersTotal = info.chaptersTotal;
    }
    if (info.volumesTotal && info.volumesTotal !== entry.volumesTotal) {
      changes.push(`volumes ${entry.volumesTotal ?? '?'} → ${info.volumesTotal}`);
      entry.volumesTotal = info.volumesTotal;
    }
    if (info.pubStatus && info.pubStatus !== entry.pubStatus) {
      changes.push(`status ${PUB_LABELS[entry.pubStatus] || '?'} → ${PUB_LABELS[info.pubStatus]}`);
      entry.pubStatus = info.pubStatus;
    }
    if (info.latestChapter && info.latestChapter !== entry.latestChapter) {
      changes.push(`latest chapter ${entry.latestChapter ?? '?'} → ${info.latestChapter}`);
      entry.latestChapter = info.latestChapter;
    }
    if (info.malId && !entry.malId) entry.malId = info.malId; // not worth a log line
    if (changes.length) entry.updatedAt = Date.now();
    return changes;
  }

  // Chapters released since you last read, for series you are reading.
  function newChapterCount(e) {
    if (e.status !== 'reading' && e.status !== 'rereading') return 0;
    if (e.progressType && e.progressType !== 'chapters') return 0;
    if (e.pubStatus === 'cancelled' || !e.latestChapter) return 0;
    return Math.max(0, e.latestChapter - (e.chaptersRead || 0));
  }

  // Finds the MangaUpdates id for an entry that has none, accepting only an exact (normalised) title match.
  async function findMuId(entry) {
    try {
      const res = await fetchMangaUpdatesSearch(entry.title);
      if (!res.ok) return null;
      const record = (await res.json()).results?.[0]?.record;
      if (!record?.series_id) return null;
      const want = titleKeys(entry);
      return want.has(normTitle(record.title)) ? record.series_id : null;
    } catch (_) {
      return null;
    }
  }

  // ids: entry ids to refresh, or null for every entry that has an AniList / MangaUpdates id.
  // opts.silent: no log panel and no restore point (used by the automatic check); reports through a notice instead.
  async function syncProgress(ids = null, opts = {}) {
    if (_progressSyncRunning) return;
    const silent = !!opts.silent;
    const log = silent ? () => {} : logLine;
    const pool = ids ? entries.filter(e => ids.includes(e.id)) : entries;
    const targets = pool.filter(e => e.anilistId || e.muId);
    if (!silent) openLookupLog();
    if (!targets.length) {
      log(ids
        ? ':info: No AniList or MangaUpdates id stored for this entry. Use the AniList / MangaUpd button to pull info first.'
        : ':info: No entries have an AniList or MangaUpdates id yet. Pull info from AniList or MangaUpdates first.', 'info');
      return;
    }
    _progressSyncRunning = true;
    const restoreId = !silent && targets.length > 1 ? await takeRestorePoint('Before syncing totals & status') : null;
    log(`:refresh-cw: Refreshing ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'}…`, 'info');
    let changed = 0, failed = 0;
    const newlyReleased = [];
    try {
      const media = new Map();
      const aniIds = [...new Set(targets.map(e => e.anilistId).filter(Boolean))];
      for (let i = 0; i < aniIds.length; i += 50) {
        try {
          const part = await fetchAniListMedia(aniIds.slice(i, i + 50));
          part.forEach((v, k) => media.set(k, v));
        } catch (e) {
          log(':circle-x: AniList: ' + e.message, 'err');
        }
      }
      for (const entry of targets) {
        const m = media.get(entry.anilistId);
        const before = newChapterCount(entry);
        // an ongoing series you are reading needs a MangaUpdates id to know its latest chapter
        if (!entry.muId && m?.status === 'RELEASING' && (entry.status === 'reading' || entry.status === 'rereading')) {
          const found = await findMuId(entry);
          if (found) { entry.muId = found; entry.updatedAt = Date.now(); }
        }
        let series;
        // MangaUpdates fills the gap when AniList has no chapter count (ongoing series) or no id
        if (entry.muId && (!positiveInt(m?.chapters) || m?.status === 'RELEASING')) {
          try {
            series = await fetchMuSeries(entry.muId);
            await new Promise(r => setTimeout(r, 400)); // be polite to the MangaUpdates API
          } catch (e) {
            if (e.unauthenticated) { handleSessionExpired(); break; }
            log(`:circle-x: ${entry.title}: ${e.message}`, 'err');
            failed++;
          }
        }
        if (!m && !series) continue;
        const changes = applyRemoteInfo(entry, remoteInfo(m, series));
        if (changes.length) {
          changed++;
          log(`:circle-check: ${entry.title}: ${changes.join(', ')}`, 'ok');
          if (newChapterCount(entry) > before) newlyReleased.push(entry.title);
        }
      }
      if (changed) {
        save();
        renderEntries();
      }
      if (!silent && changed && restoreId) offerUndo(restoreId, `Updated ${changed} entr${changed === 1 ? 'y' : 'ies'} from AniList / MangaUpdates.`);
      if (silent && newlyReleased.length) {
        showNotice(`New chapters: ${newlyReleased.slice(0, 4).join(', ')}${newlyReleased.length > 4 ? ` and ${newlyReleased.length - 4} more` : ''}`, { ms: 15000 });
      }
      log(`Done: ${changed} updated, ${targets.length - changed - failed} unchanged${failed ? `, ${failed} failed` : ''}.`, changed ? 'ok' : 'info');
    } finally {
      _progressSyncRunning = false;
    }
  }

  // On start-up, look for new chapters of the series you are reading, at most every 12 hours.
  async function maybeAutoCheck() {
    if (settings.autoCheckUpdates === false) return;
    if (Date.now() - (settings.lastUpdateCheck || 0) < AUTO_CHECK_EVERY_MS) return;
    const ids = entries.filter(e => (e.status === 'reading' || e.status === 'rereading') && (e.anilistId || e.muId) && e.pubStatus !== 'finished' && e.pubStatus !== 'cancelled').map(e => e.id);
    if (!ids.length) return;
    settings.lastUpdateCheck = Date.now();
    localStorage.setItem(storeKey('mangaSettings'), JSON.stringify(settings));
    scheduleSyncToServer({ settings });
    await syncProgress(ids, { silent: true });
  }
