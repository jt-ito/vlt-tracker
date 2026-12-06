  // ── Cloudflare Panel ──────────────────────────────────────────────────────
  function openCfPanel(url) {
    cfPanelUrl = url;
    document.getElementById('importBackdrop').classList.add('hidden');
    document.getElementById('cfPanelBackdrop').classList.remove('hidden');
    document.getElementById('cfGrabBtn').disabled = false;

    document.getElementById('cfServerStatus').classList.remove('hidden');
    document.getElementById('cfServerStatusText').textContent = 'Connecting…';
    document.getElementById('cfServerStatusSub').textContent = 'Initial connection in progress…';
    document.getElementById('cfPanelSubtitle').textContent = 'Working…';

    const extLink = document.getElementById('cfExternalLink');
    if (extLink) extLink.href = url;
    const manualHtml = document.getElementById('cfManualHtml');
    if (manualHtml) manualHtml.value = '';
    const screenImg = document.getElementById('cfScreenImg');
    if (screenImg) { screenImg.style.display = 'none'; screenImg.src = ''; }
    const remoteLoad = document.getElementById('cfRemoteLoading');
    if (remoteLoad) remoteLoad.style.display = 'flex';
    const badge = document.getElementById('cfClickBadge');
    if (badge) badge.style.display = 'none';

    fetch('/api/cf-open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    })
      .then(r => r.json())
      .then(({ sessionId, headless, error }) => {
        if (error) throw new Error(error);
        cfServerSessionId = sessionId;
        if (headless) {
          document.getElementById('cfPanelSubtitle').textContent = 'Attempting bypass & streaming screen…';
          document.getElementById('cfServerStatusText').innerHTML = iconText('hourglass', 'Solving Cloudflare challenge…');
          document.getElementById('cfServerStatusSub').textContent =
            'Click the verification checkbox in the preview below if prompted, or solve in your browser and paste HTML.';
        } else {
          document.getElementById('cfPanelSubtitle').textContent = 'Solve the challenge in the Chrome window — detecting automatically…';
          document.getElementById('cfServerStatusText').textContent = 'Chrome window is open — solve the challenge';
          document.getElementById('cfServerStatusSub').textContent =
            'A Chrome window has opened on the server — solve the Cloudflare challenge there. ' +
            'We\'ll detect when it\'s done and close the window automatically.';
        }
        cfPollInterval = setInterval(() => tryCfExtract(), 2000);
        // Stop after 2 minutes if headless bypass doesn't complete
        cfPollTimeout = setTimeout(() => {
          clearInterval(cfPollInterval); cfPollInterval = null;
          document.getElementById('cfServerStatusText').innerHTML = iconText('timer', 'Timed out');
          document.getElementById('cfServerStatusSub').textContent =
            'Automatic attempt timed out. Open in your browser (Open in New Tab) and paste the page HTML below.';
          document.getElementById('cfGrabBtn').disabled = false;
        }, 120000);
      })
      .catch(err => {
        document.getElementById('cfServerStatusText').innerHTML = iconText('circle-x', err.message);
        document.getElementById('cfServerStatusSub').textContent =
          'Make sure the VLT Tracker server is running.';
      });
  }

  function closeCfPanel() {
    clearInterval(cfPollInterval);
    cfPollInterval = null;
    clearTimeout(cfPollTimeout);
    cfPollTimeout = null;
    if (cfServerSessionId) {
      fetch('/api/cf-close/' + cfServerSessionId, { method: 'POST' }).catch(() => {});
    }
    cfPanelUrl = '';
    cfServerSessionId = null;
    document.getElementById('cfPanelBackdrop').classList.add('hidden');
  }

  async function tryCfExtract() {
    const savedUrl = cfPanelUrl;
    if (!savedUrl) return;

    if (!cfServerSessionId) return;
    try {
      const res = await fetch('/api/cf-result/' + cfServerSessionId);
      const data = await res.json();

      // Update live screencast if provided
      if (data.screenshot) {
        const img = document.getElementById('cfScreenImg');
        const loading = document.getElementById('cfRemoteLoading');
        if (img) {
          img.src = 'data:image/jpeg;base64,' + data.screenshot;
          img.style.display = 'block';
        }
        if (loading) loading.style.display = 'none';
      }

      if (data.status === 'done') {
        clearInterval(cfPollInterval);
        cfPollInterval = null;
        const result = { ...parseHtmlMeta(data.html), url: savedUrl };
        _cacheFetchMode(savedUrl, 'cf');
        closeCfPanel();
        document.getElementById('importBackdrop').classList.remove('hidden');
        showImportPreview(result, savedUrl);
      } else if (data.status === 'downloading') {
        document.getElementById('cfServerStatusText').innerHTML = iconText('download', data.message || 'Downloading browser…');
        document.getElementById('cfServerStatusSub').textContent = 'One-time download, will be saved for future use.';
      } else if (data.status === 'error') {
        clearInterval(cfPollInterval);
        cfPollInterval = null;
        document.getElementById('cfServerStatusText').innerHTML = iconText('circle-x', data.error);
        document.getElementById('cfServerStatusSub').textContent =
          'Challenge could not be passed automatically. Please open in your browser (Open in New Tab), pass the check, and paste the page HTML below.';
        document.getElementById('cfGrabBtn').disabled = false;
      }
      // status 'open' or 'notfound': keep polling
    } catch(e) {
      // network glitch — keep polling
    }
  }

  async function onCfScreenClick(e) {
    if (!cfServerSessionId) return;
    const img = document.getElementById('cfScreenImg');
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const rect = img.getBoundingClientRect();
    const scaleX = (img.naturalWidth || 1280) / rect.width;
    const scaleY = (img.naturalHeight || 800) / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    const badge = document.getElementById('cfClickBadge');
    if (badge) badge.style.display = 'inline-block';

    try {
      const res = await fetch('/api/cf-click/' + cfServerSessionId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x, y }),
      });
      const data = await res.json();
      if (data && data.screenshot) {
        img.src = 'data:image/jpeg;base64,' + data.screenshot;
      }
    } catch (_) {
    } finally {
      if (badge) badge.style.display = 'none';
    }
  }

  function parsePastedCfHtml() {
    const raw = (document.getElementById('cfManualHtml')?.value || '').trim();
    if (!raw) {
      showMessage('Please paste the page HTML source first.');
      return;
    }
    const savedUrl = cfPanelUrl || (document.getElementById('importUrl')?.value || '').trim();
    const result = { ...parseHtmlMeta(raw), url: savedUrl };
    if (!result.title) {
      const m = raw.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (m) result.title = m[1].trim();
    }
    _cacheFetchMode(savedUrl, 'cf');
    closeCfPanel();
    document.getElementById('importBackdrop').classList.remove('hidden');
    showImportPreview(result, savedUrl);
  }

  async function cfGrabNow() {
    const manual = (document.getElementById('cfManualHtml')?.value || '').trim();
    if (manual) {
      parsePastedCfHtml();
      return;
    }
    document.getElementById('cfGrabBtn').disabled = true;
    await tryCfExtract();
    // Re-enable only if panel is still open (tryCfExtract didn’t close it)
    const btn = document.getElementById('cfGrabBtn');
    if (btn) btn.disabled = false;
  }
