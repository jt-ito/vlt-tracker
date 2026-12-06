  // ── Main scrape entry point ──────────────────────────────────────────────
  async function scrapeUrl() {
    const rawUrl = document.getElementById('importUrl').value.trim();
    if (!rawUrl) {
      document.getElementById('importUrl').style.borderColor = '#ef4444';
      setTimeout(() => document.getElementById('importUrl').style.borderColor = '', 1500);
      return;
    }

    const btn = document.getElementById('importFetchBtn');
    const statusEl = document.getElementById('importStatus');
    const resultEl = document.getElementById('importResult');
    const statusText = document.getElementById('importStatusText');

    btn.disabled = true;
    btn.textContent = 'Fetching…';
    statusEl.classList.remove('hidden');
    statusText.textContent = 'Detecting site…';
    resultEl.classList.add('hidden');
    document.getElementById('importDupe').classList.add('hidden');

    try {
      let result = null;

      // 1. Try known-site APIs first (no CF involved)
      statusText.textContent = 'Checking for official API…';
      result = await tryMangaDex(rawUrl).catch(e => { if (e.unauthenticated) throw e; return null; });
      if (!result) result = await tryNH(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
      if (!result) result = await tryAniList(rawUrl).catch(e => { if (e.unauthenticated) throw e; return null; });
      if (!result) result = await tryHitomi(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
      if (!result) result = await tryAtsu(rawUrl).catch(e => { if (e.notFound || e.unauthenticated) throw e; return null; });
      if (!result) result = await tryHentaiFC(rawUrl).catch(e => { if (e.cfDetected || e.unauthenticated) throw e; return null; });

      // Use session cache to skip approaches that are known to fail for this host.
      const _cachedMode = _getCachedFetchMode(rawUrl);
      if (_cachedMode === 'cf') {
        // CF bypass was needed last time — jump straight to it
        const e = new Error('CF bypass required (cached)');
        e.cfDetected = true;
        throw e;
      }
      // 2. Fetch the page through the server proxy + parse its HTML meta
      if (!result) {
        const html = await fetchViaProxy(rawUrl, statusText);
        statusText.textContent = 'Parsing page…';
        result = { ...parseHtmlMeta(html), url: rawUrl };
      }

      const { title, image, author, description } = result;

      // Enrich tags from AniList + MangaUpdates if the page didn't provide any
      if ((!result.tags || result.tags.length === 0) && title) {
        statusText.textContent = 'Looking up tags…';
        const [aniTags, muTags] = await Promise.allSettled([
          searchAniListTags(title),
          searchMangaUpdatesTags(title),
        ]);
        const combined = [
          ...(aniTags.status === 'fulfilled' ? aniTags.value : []),
          ...(muTags.status === 'fulfilled' ? muTags.value : []),
        ];
        if (combined.length) result.tags = [...new Set(combined)];
      }

      statusEl.classList.add('hidden');
      showImportPreview(result, rawUrl);
    } catch (err) {
      statusEl.classList.add('hidden');
      if (err.unauthenticated) {
        statusEl.classList.remove('hidden');
        statusText.innerHTML = svgIcon('triangle-alert') + ' <strong>Session expired.</strong> Please <a href="/login" style="color:var(--accent,#6366f1);text-decoration:underline;">log in again</a>.';
        btn.disabled = false;
        btn.textContent = 'Log In';
        btn.onclick = () => { window.location.href = '/login'; };
        handleSessionExpired();
        setTimeout(() => { window.location.href = '/login'; }, 1500);
      } else if (err.notFound) {
        statusEl.classList.remove('hidden');
        statusText.innerHTML = iconText('circle-x', 'Gallery not found — this ID does not exist on NH');
        btn.disabled = false;
        btn.textContent = 'Retry';
        btn.onclick = () => scrapeUrl();
      } else if (err.cfDetected) {
        // Show brief notice then open in-app iframe panel
        document.getElementById('cfDetectNotice').classList.remove('hidden');
        btn.disabled = true;
        btn.textContent = 'Opening panel…';
        setTimeout(() => {
          document.getElementById('cfDetectNotice').classList.add('hidden');
          openCfPanel(rawUrl);
          btn.disabled = false;
          btn.textContent = 'Fetch & Continue';
          btn.onclick = scrapeUrl;
        }, 800);
      } else {
        statusEl.classList.remove('hidden');
        statusText.innerHTML = iconText('circle-x', err.message);
        btn.disabled = false;
        btn.textContent = 'Retry';
        btn.onclick = () => scrapeUrl();
      }
    }
  }

  function isCloudflarePage(html) {
    if (!html || typeof html !== 'string') return false;
    // Only match actual challenge/interstitial pages — NOT pages that merely use CF
    // cf_clearance appears in normal pages that already passed CF, so we exclude it
    const hardMatch =
      html.includes('__cf_chl_opt') ||          // CF challenge JS object
      html.includes('cf-browser-verification') || // CF challenge form class
      html.includes('cloudflare.com/cdn-cgi/challenge') || // challenge iframe src
      /window\._cf_chl_ctx\b/.test(html);        // older CF challenge context
    const softMatch =
      /<title>[^<]*Just a moment/i.test(html) || // title is literally "Just a moment..."
      /Checking your browser before accessing/i.test(html); // CF interstitial text
    return hardMatch || softMatch;
  }
