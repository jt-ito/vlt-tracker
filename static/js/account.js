  // ── Alt Titles (modal) ───────────────────────────────────────────────────────
  function renderAltTitlesPreview() {
    const container = document.getElementById('altTitlesPreview');
    if (!container) return;
    if (!altTitlesState.length) {
      container.innerHTML = '<span style="color:var(--text-muted);font-size:0.78rem">None yet</span>';
      return;
    }
    container.innerHTML = altTitlesState.map((t, i) =>
      `<span class="tag-pill" style="display:inline-flex;align-items:center;gap:5px;max-width:100%">
         <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(t)}</span>
         <button type="button" onclick="removeAltTitle(${i})"
           style="background:none;border:none;cursor:pointer;color:var(--text-muted);font-size:1rem;
                  line-height:1;padding:0;flex-shrink:0" title="Remove">&times;</button>
       </span>`
    ).join('');
  }

  function addAltTitle() {
    const input = document.getElementById('fAltTitleInput');
    const val = input.value.trim();
    if (val && !altTitlesState.includes(val)) {
      altTitlesState.push(val);
      renderAltTitlesPreview();
    }
    input.value = '';
    input.focus();
  }

  function removeAltTitle(i) {
    altTitlesState.splice(i, 1);
    renderAltTitlesPreview();
  }

  function altTitleKeydown(e) {
    if (e.key === 'Enter') { e.preventDefault(); addAltTitle(); }
  }

  // ── Account management (admin only) ──────────────────────────────────────────
  async function loadAccountsList() {
    try {
      const r = await fetch('/api/auth/users');
      if (!r.ok) return;
      const { users } = await r.json();
      const list = document.getElementById('accountsList');
      if (!list) return;
      list.innerHTML = users.map(u => `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--border)">
          <span style="font-size:0.88rem;color:var(--text)">
            ${escHtml(u.username)}
            ${u.isAdmin ? '<span style="font-size:0.72rem;color:var(--accent-hover);margin-left:6px">admin</span>' : ''}
          </span>
          ${u.id !== currentUser.id
            ? `<button class="btn btn-ghost" style="font-size:0.78rem;padding:3px 8px;color:var(--danger);flex-shrink:0"
                 onclick="deleteAccount(${Number(u.id)}, ${escHtml(JSON.stringify(u.username))})">Delete</button>`
            : '<span style="font-size:0.78rem;color:var(--text-muted);flex-shrink:0">(you)</span>'}
        </div>
      `).join('');
    } catch {}
  }

  async function createAccount(e) {
    e.preventDefault();
    const username = document.getElementById('newAccUser').value.trim();
    const password = document.getElementById('newAccPass').value;
    const msgEl = document.getElementById('accountMsg');
    msgEl.style.display = 'none';
    if (!username || password.length < 8) {
      msgEl.textContent = 'Username required; password must be ≥ 8 characters.';
      msgEl.style.display = '';
      return;
    }
    try {
      const r = await fetch('/api/auth/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const d = await r.json();
      if (r.ok) {
        document.getElementById('newAccUser').value = '';
        document.getElementById('newAccPass').value = '';
        loadAccountsList();
      } else {
        msgEl.textContent = d.error || 'Failed to create account.';
        msgEl.style.display = '';
      }
    } catch {
      msgEl.textContent = 'Server error.';
      msgEl.style.display = '';
    }
  }

  async function deleteAccount(id, username) {
    if (!await askConfirm(`Delete account "${username}" and all their saved library data? This cannot be undone.`, { title: 'Delete account', confirmLabel: 'Delete', danger: true })) return;
    try {
      const r = await fetch(`/api/auth/users/${id}`, { method: 'DELETE' });
      if (r.ok) loadAccountsList();
    } catch {}
  }

  // ── Server-side secrets (API keys stored server-side, never in the browser) ──
  // Keys are saved to the server via POST /api/secrets/:name and encrypted
  // server-side with AES-256-GCM using a per-user derived key.
  // The plaintext is never returned to the client after saving.

  async function loadNhKeyField() {
    const el = document.getElementById('settingNhKey');
    el.value = '';
    el.placeholder = 'Paste API key…';
    el.type = 'password';
    document.getElementById('nhKeyEyeBtn').textContent = '\u{1F441}';
    try {
      const r = await fetch('/api/secrets/nh-key/status');
      const d = await r.json();
      if (d.saved) el.placeholder = '••••• (saved — paste to replace)';
    } catch {}
  }
  async function saveNhKey() {
    const val = document.getElementById('settingNhKey').value.trim();
    if (!val) return;
    const btn = document.getElementById('saveNhKeyBtn');
    btn.disabled = true;
    try {
      const r = await fetch('/api/secrets/nh-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: val }),
      });
      if (r.ok) {
        document.getElementById('settingNhKey').value = '';
        btn.textContent = 'Saved \u2713';
        setTimeout(() => { btn.textContent = 'Save'; btn.disabled = false; loadNhKeyField(); }, 1500);
      } else {
        btn.disabled = false;
      }
    } catch { btn.disabled = false; }
  }
  async function clearNhKey() {
    await fetch('/api/secrets/nh-key', { method: 'DELETE' });
    document.getElementById('settingNhKey').value = '';
    loadNhKeyField();
  }
  function toggleNhKeyVisibility() {
    const el = document.getElementById('settingNhKey');
    const btn = document.getElementById('nhKeyEyeBtn');
    if (el.type === 'password') {
      el.type = 'text';
      btn.style.opacity = '1';
    } else {
      el.type = 'password';
      btn.style.opacity = '0.6';
    }
  }


  // Heuristic to distinguish Romaji from English without network calls
  function guessLatinLanguage(s) {
    let enScore = 0;
    let roScore = 0;
    
    const words = s.toLowerCase().match(/\b[a-z]+\b/g) || [];
    const enWords = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'is', 'for', 'with', 'on', 'at', 'by', 'from', 'up', 'about', 'into', 'over', 'after', 'my', 'your', 'his', 'her', 'our', 'their', 'this', 'that', 'these', 'those', 'it', 'he', 'she', 'they', 'we', 'i', 'you', 'what', 'who', 'where', 'when', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'can', 'will', 'just', 'should', 'now', 'love', 'girl', 'boy', 'man', 'woman', 'day', 'night', 'time', 'world', 'life', 'school', 'story']);
    const roWords = new Set(['ga', 'wa', 'ni', 'de', 'wo', 'kara', 'made', 'yori', 'mo', 'desu', 'masu', 'da', 'na', 'yo', 'ne', 'ka', 'suru', 'shite', 'iru', 'aru', 'nai', 'noda', 'ndesu', 'san', 'kun', 'chan', 'sama', 'senpai', 'kouhai', 'sensei', 'boku', 'ore', 'watashi', 'kimi', 'anata', 'omae', 'kisama', 'temee', 'ano', 'sono', 'kono', 'dono', 'kore', 'sore', 'are', 'dore', 'koko', 'soko', 'asoko', 'doko', 'kochira', 'sochira', 'achira', 'dochira']);
    const roSeqs = /shi|tsu|chi|chu|sho|kya|kyu|kyo|ryo|ryu|gyo|gya|gyu|nya|nyu|nyo|sha|shu|sho|ja|ju|jo|cha|chu|cho|mya|myu|myo|rya|ryu|ryo|pya|pyu|pyo/g;

    for (const w of words) {
      if (enWords.has(w)) enScore += 2;
      if (roWords.has(w)) roScore += 2;
      if (/^[a-z]{3,}[aiueo]$/.test(w) && !enWords.has(w)) roScore += 0.5;
    }
    
    const seqMatches = s.toLowerCase().match(roSeqs);
    if (seqMatches) roScore += seqMatches.length * 2;
    
    return enScore > roScore ? 'en' : (roScore > enScore ? 'ja-ro' : 'en');
  }

  // Pick the best title from a pipe-separated string based on language setting.
  // Sites like nhentai encode: "English Title | Japanese Title" or similar.
  function pickTitle(raw) {
    if (!raw) return '';
    const parts = raw.split(/[|｜]/).map(s => s.trim()).filter(Boolean);
    let picked;

    if (parts.length <= 1) {
      picked = raw.trim();
    } else {
      const isCJK = s => /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(s);
      const isLatin = s => /^[\x00-\x7f\s\-'.,!?()[\]]+$/.test(s);

      // Classify all parts
      const classified = parts.map(p => {
        if (isCJK(p)) return { text: p, lang: 'ja' };
        if (isLatin(p)) return { text: p, lang: guessLatinLanguage(p) };
        return { text: p, lang: 'unknown' };
      });

      const prefLang = settings.lang || 'en';

      if (prefLang === 'en') {
        const enParts = classified.filter(c => c.lang === 'en');
        picked = enParts.length ? enParts[enParts.length - 1].text : parts[parts.length - 1];
      } else if (prefLang === 'ja' || prefLang === 'zh' || prefLang === 'ko') {
        const jaParts = classified.filter(c => c.lang === 'ja');
        picked = jaParts.length ? jaParts[0].text : parts[0];
      } else if (prefLang === 'ja-ro') {
        const roParts = classified.filter(c => c.lang === 'ja-ro');
        picked = roParts.length ? roParts[0].text : (classified.find(c => c.lang === 'en')?.text || parts[0]);
      } else {
        picked = parts[0];
      }
    }

    // Strip metadata/status bracket tags commonly appended to doujin titles
    picked = picked
      .replace(/\s*\[(ongoing|completed?|end(ed)?|hiatus|dropped|english|digital|raw|translated?|decensored|uncensored|dl[- ]?ver?|digital)\]\s*/gi, ' ')
      .replace(/\s*=+[^=]+=+\s*/g, ' ')   // =TranslatorGroup= credits
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+[.,;:-]+\s*$/, '')     // Strip trailing punctuation like ' .'
      .trim();
    return picked;
  }
  let anilistIdState = null; // AniList media id of the entry open in the modal
  let muIdState = null; // MangaUpdates series id of the entry open in the modal
  let malIdState = null; // MyAnimeList id (AniList reports it as idMal), used for MAL exports
  let pubStatusState = null; // publication status (releasing / finished / …) of the entry open in the modal
  let cfPollInterval = null;
  let cfPollTimeout = null;
  let cfServerSessionId = null;

  const STATUS_LABELS = {
    reading: 'Reading',
    planning: 'Planning',
    completed: 'Completed',
    paused: 'Paused',
    rereading: 'Re-reading',
    dropped: 'Dropped',
  };
