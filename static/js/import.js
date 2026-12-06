  function showImportPreview(result, url) {
    const { title = '', image = '', author = '', description = '', tags = [], altTitles = [], chaptersTotal = null } = result;
    const resolvedImg = image;
    const safeImg = safeImgSrc(resolvedImg);
    const rThumb = document.getElementById('importResultThumb');
    rThumb.innerHTML = safeImg
      ? `<img src="${safeImg}" onerror="coverFallback(this)" alt="cover" />`
      : svgIcon('book-open');
    document.getElementById('importResultTitle').textContent = title || '(No title found)';
    const chapterSuffix = chaptersTotal != null ? ` · ${chaptersTotal} ch` : '';
    document.getElementById('importResultAuthor').textContent = author
      ? `by ${author}${altTitles.length ? ` · ${altTitles.length} alt title${altTitles.length > 1 ? 's' : ''} found` : ''}${chapterSuffix}`
      : altTitles.length ? `${altTitles.length} alt title${altTitles.length > 1 ? 's' : ''} found${chapterSuffix}` : `(Author not detected)${chapterSuffix}`;
    document.getElementById('importResultTags').innerHTML = tags.length
      ? tags.slice(0,15).map(t => `<span class="tag-pill">${escHtml(t)}</span>`).join('')
      : '';
    document.getElementById('importStatus').classList.add('hidden');
    document.getElementById('importResult').classList.remove('hidden');
    // Flag duplicates here, before the user commits to editing.
    const dupe = findDuplicate({ title, altTitles, link: url });
    document.getElementById('importDupe').classList.toggle('hidden', !dupe);
    if (dupe) document.getElementById('importDupeDetail').textContent = `"${dupe.entry.title}" (${dupe.reason}). You can still continue.`;
    const btn = document.getElementById('importFetchBtn');
    btn.disabled = false;
    btn.textContent = 'Use this & Edit';
    btn.onclick = () => applyScrapedData({ title, image, author, description, tags, altTitles, chaptersTotal, url });
  }

  function applyScrapedData({ title, image, author, description, tags, altTitles, chaptersTotal, url }) {
    closeImportModal();
    openModal();
    document.getElementById('fTitle').value = title || '';
    document.getElementById('fAuthor').value = author || '';
    document.getElementById('fLink').value = url || '';
    document.getElementById('fThumb').value = image || '';
    if (chaptersTotal != null && !document.getElementById('fChaptersTotal').value) {
      document.getElementById('fChaptersTotal').value = chaptersTotal;
    }
    document.getElementById('fTags').value = (tags || []).join(', ');
    renderTagsPreview();
    previewThumb();
    // Populate alt titles
    altTitlesState = [...(altTitles || [])];
    renderAltTitlesPreview();
    updateMoreDetails();
  }

  // ── Keyboard ──
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeModal(); closeImportModal(); closeImportMenu(); closeCfPanel(); closeSauceModal(); closeSettings(); if (!batchRunning) closeBatchImport(); }
  });
