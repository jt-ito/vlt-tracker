  // ── Tag management ───────────────────────────────────────────────────────────
  // Pulling from several sources produces near-duplicates ("Slice of Life" / "slice-of-life").
  // This dialog renames, merges and deletes tags across the whole library, with an undo.

  let _tagSelected = new Set();

  const tagKey = t => normTitle(t).replace(/ /g, '');

  function openTagManager() {
    _tagSelected = new Set();
    document.getElementById('tagMgrSearch').value = '';
    renderTagManager();
    document.getElementById('tagMgrBackdrop').classList.remove('hidden');
  }

  function closeTagManager() {
    document.getElementById('tagMgrBackdrop').classList.add('hidden');
  }

  function tagMgrEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function tagMgrButton(label, onclick, cls = 'btn btn-ghost') {
    const b = tagMgrEl('button', cls, label);
    b.type = 'button';
    b.onclick = onclick;
    return b;
  }

  // Groups of 2+ spellings that differ only by case, spacing or punctuation.
  function duplicateTagGroups(counts) {
    const groups = new Map();
    for (const [name, n] of counts) {
      const k = tagKey(name);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push({ name, n });
    }
    return [...groups.values()].filter(g => g.length > 1).map(g => g.sort((a, b) => b.n - a.n));
  }

  function renderTagManager() {
    const counts = getAllTagCounts();
    const q = document.getElementById('tagMgrSearch').value.trim().toLowerCase();
    const body = document.getElementById('tagMgrBody');
    body.textContent = '';

    const dupes = duplicateTagGroups(counts);
    if (dupes.length && !q) {
      body.appendChild(tagMgrEl('div', 'settings-section-title', 'Possible duplicates'));
      for (const g of dupes) {
        const row = tagMgrEl('div', 'restore-row');
        const info = tagMgrEl('div', 'restore-info');
        info.appendChild(tagMgrEl('div', 'restore-label', g.map(t => `${t.name} (${t.n})`).join('  ·  ')));
        row.appendChild(info);
        row.appendChild(tagMgrButton(`Merge into "${g[0].name}"`, () => mergeTags(g.slice(1).map(t => t.name), g[0].name), 'btn btn-primary'));
        body.appendChild(row);
      }
    }

    body.appendChild(tagMgrEl('div', 'settings-section-title', 'All tags'));
    const all = [...counts].filter(([t]) => !q || t.toLowerCase().includes(q)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (!all.length) body.appendChild(tagMgrEl('div', 'settings-desc', counts.size ? 'No tag matches that search.' : 'No tags yet.'));
    for (const [tag, n] of all) {
      const row = tagMgrEl('div', 'restore-row');
      const label = tagMgrEl('label', 'tagmgr-name');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = _tagSelected.has(tag);
      cb.onchange = () => { cb.checked ? _tagSelected.add(tag) : _tagSelected.delete(tag); updateTagMgrBar(); };
      label.append(cb, tagMgrEl('span', null, `${tag} `), tagMgrEl('span', 'settings-desc', `(${n})`));
      const actions = tagMgrEl('div', 'tagmgr-actions');
      actions.append(
        tagMgrButton('Rename', async () => { const to = await askText(`Rename "${tag}" to (an existing tag name merges them):`, { title: 'Rename tag', value: tag, confirmLabel: 'Rename' }); if (to?.trim()) renameTag(tag, to); }),
        tagMgrButton('Delete', async () => { if (await askConfirm(`Remove the tag "${tag}" from ${n} entr${n === 1 ? 'y' : 'ies'}?`, { title: 'Delete tag', confirmLabel: 'Remove', danger: true })) deleteTag(tag); }),
      );
      row.append(label, actions);
      body.appendChild(row);
    }
    updateTagMgrBar();
  }

  function updateTagMgrBar() {
    const n = _tagSelected.size;
    const bar = document.getElementById('tagMgrMerge');
    bar.disabled = n < 2;
    bar.textContent = n < 2 ? 'Merge selected…' : `Merge ${n} selected…`;
  }

  async function mergeSelectedTags() {
    const names = [..._tagSelected];
    if (names.length < 2) return;
    const to = await askText(`Merge ${names.length} tags into one. New name:`, { title: 'Merge tags', value: names[0], confirmLabel: 'Merge' });
    if (to?.trim()) mergeTags(names, to);
  }

  async function renameTag(from, to) { return mergeTags([from], to); }
  async function deleteTag(tag) { return rewriteTags(t => (t === tag ? null : t), `Removed the tag "${tag}"`); }

  async function mergeTags(froms, to) {
    to = to.trim().slice(0, 100);
    if (!to) return;
    const set = new Set(froms);
    if (froms.length === 1 && froms[0] === to) return;
    return rewriteTags(t => (set.has(t) ? to : t), froms.length === 1 ? `Renamed "${froms[0]}" to "${to}"` : `Merged ${froms.length} tags into "${to}"`, froms);
  }

  // fn(tag) returns the new tag, or null to drop it.
  async function rewriteTags(fn, label, touched = []) {
    const hit = entries.filter(e => (e.tags || []).some(t => fn(t) !== t));
    if (!hit.length) { showNotice('No entries use that tag.'); return; }
    const restoreId = await takeRestorePoint('Before: ' + label);
    for (const e of hit) e.tags = [...new Set(e.tags.map(fn).filter(Boolean))];
    for (const t of touched) tagFilters.delete(t);
    _tagSelected = new Set();
    save();
    renderEntries();
    if (typeof refreshTagPills === 'function') refreshTagPills();
    renderTagManager();
    offerUndo(restoreId, `${label} (${hit.length} entr${hit.length === 1 ? 'y' : 'ies'}).`);
  }

  // ── Bulk tag the entries currently shown ─────────────────────────────────────
  function parseTagInput(s) { return String(s || '').split(',').map(t => t.trim().slice(0, 100)).filter(Boolean); }

  // Pure: returns the new tag list. Matching is case-insensitive; added tags keep the typed spelling.
  function bulkTagResult(tags, add, remove) {
    const drop = new Set(remove.map(t => t.toLowerCase()));
    const out = (tags || []).filter(t => !drop.has(t.toLowerCase()));
    const have = new Set(out.map(t => t.toLowerCase()));
    for (const t of add) if (!have.has(t.toLowerCase())) { out.push(t); have.add(t.toLowerCase()); }
    return out;
  }

  function openBulkTag() {
    const n = getFiltered().length;
    if (!n) { showNotice('Nothing is shown, so there is nothing to tag.'); return; }
    document.getElementById('bulkTagCount').textContent = `${n} shown entr${n === 1 ? 'y' : 'ies'} will be changed.`;
    document.getElementById('bulkTagInput').value = '';
    document.getElementById('bulkTagBackdrop').classList.remove('hidden');
    document.getElementById('bulkTagInput').focus();
  }

  function closeBulkTag() {
    document.getElementById('bulkTagBackdrop').classList.add('hidden');
  }

  async function applyBulkTag(mode) {
    const names = parseTagInput(document.getElementById('bulkTagInput').value);
    if (!names.length) { document.getElementById('bulkTagInput').focus(); return; }
    const add = mode === 'add' ? names : [], remove = mode === 'remove' ? names : [];
    const targets = getFiltered().map(e => ({ e, tags: bulkTagResult(e.tags, add, remove) }))
      .filter(({ e, tags }) => tags.length !== (e.tags || []).length || tags.some((t, i) => t !== e.tags[i]));
    closeBulkTag();
    if (!targets.length) { showNotice(mode === 'add' ? 'Every shown entry already has those tags.' : 'None of the shown entries have those tags.'); return; }
    const label = `${mode === 'add' ? 'Added' : 'Removed'} ${names.map(t => `"${t}"`).join(', ')}`;
    const restoreId = await takeRestorePoint('Before: ' + label.toLowerCase() + ` on ${targets.length} entries`);
    const ids = new Map(targets.map(({ e, tags }) => [e.id, tags]));
    entries = entries.map(e => ids.has(e.id) ? sanitizeEntry({ ...e, tags: ids.get(e.id), updatedAt: Date.now() }) || e : e);
    save();
    renderEntries();
    if (typeof refreshTagPills === 'function') refreshTagPills();
    offerUndo(restoreId, `${label} on ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'}.`);
  }
