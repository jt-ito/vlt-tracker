  // ── Export ──────────────────────────────────────────────────────────────────
  function exportEntries() {
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mangalist-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ── Batch Import ─────────────────────────────────────────────────────────────
  let batchRunning = false;
  let batchAborted = false;

  function openBatchImport() {
    batchRunning = false;
    batchAborted = false;
    document.getElementById('batchStep1').classList.remove('hidden');
    document.getElementById('batchStep2').classList.add('hidden');
    document.getElementById('batchStartBtn').textContent = 'Start Import';
    document.getElementById('batchStartBtn').disabled = false;
    document.getElementById('batchStartBtn').onclick = runBatchImport;
    document.getElementById('batchCancelBtn').textContent = 'Cancel';
    document.getElementById('batchCancelBtn').classList.remove('hidden');
    document.getElementById('batchLog').innerHTML = '';
    document.getElementById('batchBackdrop').classList.remove('hidden');
  }

  function closeBatchImport() {
    if (batchRunning) batchAborted = true;
    document.getElementById('batchBackdrop').classList.add('hidden');
  }

  function batchLoadFile(input) {
    const file = input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async ev => {
      const text = ev.target.result;
      try {
        let parsed = JSON.parse(text);
        if (parsed && !Array.isArray(parsed) && parsed.app === 'vlt-tracker') parsed = parsed.entries; // "Download my data" file
        if (Array.isArray(parsed) && parsed[0]?.id && parsed[0]?.title) {
          // JSON backup — restore directly without re-scraping
          const restoreId = await takeRestorePoint('Before restoring ' + file.name);
          let added = 0;
          parsed.forEach(p => {
            const clean = sanitizeEntry(p);
            if (clean && clean.title && !entries.find(e => e.id === clean.id)) {
              entries.push(clean);
              added++;
            }
          });
          save();
          renderEntries();
          closeBatchImport();
          offerUndo(restoreId, `Restored ${added} entr${added !== 1 ? 'ies' : 'y'} from backup (${parsed.length - added} duplicate${parsed.length - added !== 1 ? 's' : ''} skipped).`);
          return;
        }
      } catch(_) {}
      // Plain text — put lines into textarea
      document.getElementById('batchUrls').value = text.trim();
      input.value = '';
    };
    reader.readAsText(file);
  }

  // Headless scrape — same pipeline as scrapeUrl() but returns result, no UI side-effects.
  async function fetchEntryData(rawUrl) {
    const dummy = { textContent: '' }; // satisfy fetchViaProxy progress arg
    let result = null;
    result = await tryMangaDex(rawUrl).catch(e => { if (e.unauthenticated) throw e; return null; });
    if (!result) result = await tryNH(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
    if (!result) result = await tryAniList(rawUrl).catch(e => { if (e.unauthenticated) throw e; return null; });
    if (!result) result = await tryHitomi(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
    if (!result) result = await tryAtsu(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
    if (!result) result = await tryHentaiFC(rawUrl).catch(e => { if (e.cfDetected || e.unauthenticated) throw e; return null; });
    if (!result) {
      const html = await fetchViaProxy(rawUrl, dummy);
      result = { ...parseHtmlMeta(html), url: rawUrl };
    }
    if ((!result.tags || result.tags.length === 0) && result.title) {
      const [a, m] = await Promise.allSettled([
        searchAniListTags(result.title),
        searchMangaUpdatesTags(result.title),
      ]);
      const combined = [
        ...(a.status === 'fulfilled' ? a.value : []),
        ...(m.status === 'fulfilled' ? m.value : []),
      ];
      if (combined.length) result.tags = [...new Set(combined)];
    }
    return result;
  }

  // For plain names (not URLs): search AniList for title/cover/tags.
  async function fetchEntryDataByName(name) {
    try {
      const query = `query($s:String){Media(search:$s,type:MANGA,sort:SEARCH_MATCH){title{romaji english native}coverImage{large}staff(perPage:1){nodes{name{full}}}genres tags{name rank}}}`;
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables: { s: name } }),
      });
      if (res.ok) {
        const json = await res.json();
        const media = json.data?.Media;
        if (media) {
          const lm = { en: 'english', 'ja-ro': 'romaji', ja: 'native', zh: 'romaji', ko: 'romaji' };
          const title = media.title[lm[settings.lang]] || media.title.english || media.title.romaji || name;
          const image = media.coverImage?.large || '';
          const author = media.staff?.nodes?.[0]?.name?.full || '';
          const tags = [
            ...(media.genres || []),
            ...(media.tags || []).slice().sort((a,b) => (b.rank||0) - (a.rank||0)).filter(t => t.rank >= 60).map(t => t.name),
          ];
          return { title, image, author, description: '', tags, url: '' };
        }
      }
    } catch(_) {}
    return { title: name, image: '', author: '', description: '', tags: [], url: '' };
  }

  function batchLogItem(icon, html) {
    const el = document.createElement('div');
    el.className = 'batch-log-item';
    el.innerHTML = `<span class="batch-log-icon">${icon}</span><span class="batch-log-text">${html}</span>`;
    const log = document.getElementById('batchLog');
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  async function runBatchImport() {
    const lines = document.getElementById('batchUrls').value
      .split('\n').map(l => l.trim()).filter(l => l.length > 0);
    if (!lines.length) return;
    const dupIdx = dupIndex();
    const restoreId = await takeRestorePoint(`Before bulk import of ${lines.length} item${lines.length === 1 ? '' : 's'}`);

    const defaultStatus = document.getElementById('batchStatus').value;
    const delay = parseInt(document.getElementById('batchDelay').value) || 2000;

    document.getElementById('batchStep1').classList.add('hidden');
    document.getElementById('batchStep2').classList.remove('hidden');
    document.getElementById('batchStartBtn').disabled = true;
    document.getElementById('batchStartBtn').textContent = 'Importing…';
    document.getElementById('batchCancelBtn').textContent = 'Stop';
    document.getElementById('batchProgressFill').style.width = '0%';
    document.getElementById('batchLog').innerHTML = '';
    batchRunning = true;
    batchAborted = false;

    let added = 0, skipped = 0, failed = 0;

    for (let i = 0; i < lines.length; i++) {
      if (batchAborted) break;
      const input = lines[i];
      const isSauceCode = /^\d+$/.test(input);
      const isUrl = !isSauceCode && /^https?:\/\//i.test(input);
      const effectiveUrl = isSauceCode ? `https://nhentai.net/g/${input}/` : input;
      const displayInput = isSauceCode ? `sauce:${input}` : (input.length > 70 ? input.slice(0, 70) + '…' : input);

      document.getElementById('batchProgressFill').style.width = (i / lines.length * 100) + '%';
      document.getElementById('batchProgressText').textContent = `${i + 1} / ${lines.length}`;

      const logEl = batchLogItem(svgIcon('hourglass'), `<strong>${escHtml(displayInput)}</strong>`);

      try {
        const result = (isUrl || isSauceCode)
          ? await fetchEntryData(effectiveUrl)
          : await fetchEntryDataByName(input);

        const title = result.title || input;
        // Skip if the fetch returned nothing useful (no title, url, or image)
        if (!result.title && !result.url && !result.image) {
          logEl.querySelector('.batch-log-icon').innerHTML = svgIcon('triangle-alert');
          logEl.querySelector('.batch-log-text').innerHTML = `Skipped (no data found): <span style="opacity:0.6">${escHtml(displayInput)}</span>`;
          skipped++;
          continue;
        }
        const isDupe = !!findDuplicate({ title, altTitles: result.altTitles, link: result.url }, null, dupIdx);

        if (isDupe) {
          logEl.querySelector('.batch-log-icon').innerHTML = svgIcon('triangle-alert');
          logEl.querySelector('.batch-log-text').innerHTML = `Skipped (duplicate): <strong>${escHtml(title)}</strong>`;
          skipped++;
        } else {
          const entry = sanitizeEntry({
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            title,
            author: result.author || '',
            link: result.url || ((isUrl || isSauceCode) ? effectiveUrl : ''),
            thumb: result.image || '',
            status: defaultStatus,
            notes: '',
            progressType: 'chapters',
            chaptersRead: null, chaptersTotal: null,
            volumesRead: null, volumesTotal: null,
            tags: result.tags || [],
            altTitles: result.altTitles || [],
            dateAdded: Date.now(),
          });
          if (entry) {
            entries.push(entry);
            dupIdx.add(entry);
            save();
            if (settings.cacheImages && entry.thumb) cacheThumb(entry.id, entry.thumb);
            logEl.querySelector('.batch-log-icon').innerHTML = svgIcon('circle-check');
            logEl.querySelector('.batch-log-text').innerHTML = `Added: <strong>${escHtml(title)}</strong>`;
            added++;
          }
        }
      } catch (err) {
        if (err.unauthenticated) {
          handleSessionExpired();
          logEl.querySelector('.batch-log-icon').innerHTML = svgIcon('triangle-alert');
          logEl.querySelector('.batch-log-text').innerHTML = `Session expired — stopped at <span style="opacity:0.6">${escHtml(displayInput)}</span>. Please log in again.`;
          failed++;
          batchAborted = true;
          break;
        }
        const iconHtml = err.cfDetected ? svgIcon('shield-alert') : svgIcon('circle-x');
        const msg = err.cfDetected ? 'Cloudflare protected — skipped'
          : err.notFound ? `Not found (404) — skipped`
          : `Failed: ${escHtml(err.message)}`;
        logEl.querySelector('.batch-log-icon').innerHTML = iconHtml;
        logEl.querySelector('.batch-log-text').innerHTML = `${msg} <span style="opacity:0.6">${escHtml(displayInput)}</span>`;
        failed++;
      }

      if (i < lines.length - 1 && !batchAborted) {
        await new Promise(r => setTimeout(r, delay));
      }
    }

    batchRunning = false;
    document.getElementById('batchProgressFill').style.width = '100%';
    document.getElementById('batchProgressText').textContent =
      batchAborted
        ? `Stopped — ${added} added, ${skipped} skipped, ${failed} failed`
        : `Done — ${added} added, ${skipped} skipped, ${failed} failed`;
    document.getElementById('batchStartBtn').textContent = 'Close';
    document.getElementById('batchStartBtn').disabled = false;
    document.getElementById('batchStartBtn').onclick = closeBatchImport;
    document.getElementById('batchCancelBtn').classList.add('hidden');
    renderEntries();
    if (added > 0) offerUndo(restoreId, `Bulk import added ${added} entr${added === 1 ? 'y' : 'ies'}.`);
  }
