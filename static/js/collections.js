  // ── Collections (custom lists beyond the six statuses) ───────────────────────
  // An entry can sit in any number of named collections ("Favourites", "To buy", …).
  // They are edited in the entry dialog and filtered from the sidebar.

  const DEFAULT_LISTS = ['Favourites', 'To buy', 'Owned'];

  function allLists() {
    const m = new Map();
    for (const e of entries) for (const l of e.lists || []) m.set(l, (m.get(l) || 0) + 1);
    return m;
  }

  function renderListsSidebar() {
    const box = document.getElementById('listsButtons');
    const section = document.getElementById('listsSection');
    if (!box || !section) return;
    const lists = [...allLists()].sort((a, b) => a[0].localeCompare(b[0]));
    if (currentList && !lists.some(([n]) => n === currentList)) currentList = '';
    section.classList.toggle('hidden', lists.length === 0);
    box.textContent = '';
    for (const [name, count] of lists) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'filter-btn' + (name === currentList ? ' active' : '');
      b.setAttribute('aria-pressed', String(name === currentList));
      const left = document.createElement('span');
      left.className = 'filter-left';
      left.innerHTML = svgIcon('folder') + ' ';
      left.append(name);
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = count;
      b.append(left, badge);
      b.onclick = () => setList(name);
      box.appendChild(b);
    }
  }

  function setList(name) {
    currentList = currentList === name ? '' : name;
    renderListsSidebar();
    renderEntries();
  }

  // Clickable chips under the Collections field: tap to add or remove a collection.
  function renderListChips() {
    const box = document.getElementById('listChips');
    if (!box) return;
    const current = document.getElementById('fLists').value.split(',').map(t => t.trim()).filter(Boolean);
    const names = [...new Set([...DEFAULT_LISTS, ...allLists().keys(), ...current])];
    box.textContent = '';
    for (const name of names) {
      const on = current.some(c => c.toLowerCase() === name.toLowerCase());
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (on ? ' on' : '');
      b.setAttribute('aria-pressed', String(on));
      b.innerHTML = svgIcon(on ? 'check' : 'plus') + ' ';
      b.append(name);
      b.onclick = () => {
        const cur = document.getElementById('fLists').value.split(',').map(t => t.trim()).filter(Boolean);
        const next = on ? cur.filter(c => c.toLowerCase() !== name.toLowerCase()) : [...cur, name];
        document.getElementById('fLists').value = next.join(', ');
        renderListChips();
      };
      box.appendChild(b);
    }
  }
