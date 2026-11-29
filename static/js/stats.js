  // ── Statistics ───────────────────────────────────────────────────────────────
  // Everything is computed in the browser from the library; nothing is sent anywhere.

  function openStats() {
    renderStats();
    document.getElementById('statsBackdrop').classList.remove('hidden');
  }

  function closeStats() {
    document.getElementById('statsBackdrop').classList.add('hidden');
  }

  function statEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The last `n` calendar months as [{ key: 'YYYY-MM', label: 'Mon YY' }], oldest first.
  function lastMonths(n) {
    const out = [];
    const d = new Date();
    d.setDate(1);
    for (let i = n - 1; i >= 0; i--) {
      const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
      out.push({ key: `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`, label: m.toLocaleString(undefined, { month: 'short', year: '2-digit' }) });
    }
    return out;
  }

  const monthKey = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

  // rows: [{ label, value }] drawn as horizontal bars with the number always written out.
  function barChart(title, rows, note) {
    const box = statEl('section', 'stat-block');
    box.appendChild(statEl('h3', 'stat-title', title));
    const max = Math.max(1, ...rows.map(r => r.value));
    const list = statEl('div', 'stat-bars');
    list.setAttribute('role', 'list');
    for (const r of rows) {
      const row = statEl('div', 'stat-row');
      row.setAttribute('role', 'listitem');
      row.appendChild(statEl('span', 'stat-label', r.label));
      const track = statEl('span', 'stat-track');
      const fill = statEl('span', 'stat-fill');
      fill.style.width = (r.value / max * 100) + '%';
      track.appendChild(fill);
      row.append(track, statEl('span', 'stat-value', String(r.value)));
      list.appendChild(row);
    }
    box.appendChild(list);
    if (note) box.appendChild(statEl('div', 'settings-desc', note));
    return box;
  }

  function renderStats() {
    const body = document.getElementById('statsBody');
    body.textContent = '';
    if (!entries.length) { body.appendChild(statEl('p', 'settings-desc', 'Nothing to show yet. Add some entries first.')); return; }

    const sum = f => entries.reduce((a, e) => a + (e[f] || 0), 0);
    const cards = statEl('div', 'stat-cards');
    for (const [value, label] of [
      [entries.length, 'Entries'],
      [entries.filter(e => e.status === 'completed').length, 'Completed'],
      [sum('chaptersRead').toLocaleString(), 'Chapters read'],
      [sum('volumesRead').toLocaleString(), 'Volumes read'],
    ]) {
      const c = statEl('div', 'stat-card');
      c.append(statEl('div', 'stat-card-value', String(value)), statEl('div', 'stat-card-label', label));
      cards.appendChild(c);
    }
    body.appendChild(cards);

    body.appendChild(barChart('By status', Object.keys(STATUS_LABELS).map(s => ({ label: STATUS_LABELS[s], value: entries.filter(e => e.status === s).length }))));

    const months = lastMonths(12);
    let approx = false;
    const done = new Map();
    for (const e of entries) {
      if (e.status !== 'completed') continue;
      const when = e.completedAt || (approx = true, e.updatedAt) || 0;
      if (when) done.set(monthKey(when), (done.get(monthKey(when)) || 0) + 1);
    }
    body.appendChild(barChart('Completed per month', months.map(m => ({ label: m.label, value: done.get(m.key) || 0 })),
      approx ? 'Entries completed before this was tracked are counted in the month they were last changed.' : null));

    const added = new Map();
    for (const e of entries) if (e.dateAdded) added.set(monthKey(e.dateAdded), (added.get(monthKey(e.dateAdded)) || 0) + 1);
    body.appendChild(barChart('Added per month', months.map(m => ({ label: m.label, value: added.get(m.key) || 0 }))));

    const tags = [...getAllTagCounts()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);
    if (tags.length) body.appendChild(barChart('Top tags', tags.map(([label, value]) => ({ label, value }))));

    const pubs = Object.keys(PUB_LABELS).map(k => ({ label: PUB_LABELS[k], value: entries.filter(e => e.pubStatus === k).length })).filter(r => r.value);
    if (pubs.length) body.appendChild(barChart('Publication status', pubs));

    const lists = [...allLists()].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value }));
    if (lists.length) body.appendChild(barChart('Collections', lists));
  }
