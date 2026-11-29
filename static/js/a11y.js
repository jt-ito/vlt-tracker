  // ── Accessibility helpers ────────────────────────────────────────────────────
  // Dialog semantics + focus handling, form-control names, and keyboard access to entry cards.

  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]):not([type=file]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const _focusReturn = new Map();

  const visible = el => el.getClientRects().length > 0;

  // Open handlers often move focus themselves before we can look, so remember the last
  // element focused outside any dialog and send focus back there when the dialog closes.
  let _lastOutsideFocus = null;
  const trackOutside = e => {
    const t = e.target.closest?.(FOCUSABLE);
    if (t && !t.closest('.modal-backdrop')) _lastOutsideFocus = t;
  };
  // clicks and key presses too: Safari doesn't focus buttons on click, and a page without window focus sends no focusin
  for (const type of ['focusin', 'click', 'keydown']) document.addEventListener(type, trackOutside, true);

  // Give every field a name: link its <label> when it sits in the same block, else fall back
  // to the block's heading text or the placeholder. Toggle switches are named after their row.
  function labelControls() {
    document.querySelectorAll('input:not([type=hidden]), select, textarea').forEach(el => {
      if (el.type === 'file') return; // hidden pickers opened from menu items
      const scope = el.closest('.field, .settings-row');
      const lab = el.closest('.field')?.querySelector('label');
      if (lab && el.id && !lab.htmlFor && !lab.contains(el) && !lab.classList.contains('toggle')) lab.htmlFor = el.id;
      const named = el.labels && [...el.labels].some(l => l.textContent.trim());
      if (named || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return;
      const text = scope?.querySelector('label:not(.toggle), .settings-label')?.textContent.trim().replace(/\s+/g, ' ');
      el.setAttribute('aria-label', (text || el.placeholder || el.title || el.id || 'Field').slice(0, 90));
    });
  }

  function focusFirst(backdrop) {
    const modal = backdrop.querySelector('.modal');
    const target = modal.querySelector('[autofocus]') || [...modal.querySelectorAll('.modal-body ' + FOCUSABLE.split(', ').join(', .modal-body '))].find(visible) || modal.querySelector('.modal-close') || modal;
    if (target === modal) modal.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  function setupDialogs() {
    document.querySelectorAll('.modal-backdrop').forEach(bd => {
      if (!bd.querySelector('.modal')) return;
      bd.setAttribute('role', 'dialog');
      bd.setAttribute('aria-modal', 'true');
      const title = bd.querySelector('.modal-title, h2, h3');
      if (title) {
        if (!title.id) title.id = (bd.id || 'dialog') + 'Title';
        bd.setAttribute('aria-labelledby', title.id);
      }
      new MutationObserver(() => {
        const open = !bd.classList.contains('hidden');
        if (open && !bd.dataset.shown) {
          bd.dataset.shown = '1';
          _focusReturn.set(bd, _lastOutsideFocus);
          setTimeout(() => focusFirst(bd), 30);
        } else if (!open && bd.dataset.shown) {
          delete bd.dataset.shown;
          let back = _focusReturn.get(bd);
          _focusReturn.delete(bd);
          // saving re-renders the list, which replaces the card that opened the dialog: find its twin
          if (back && !document.contains(back) && back.getAttribute?.('aria-label')) {
            const label = back.getAttribute('aria-label');
            back = [...document.querySelectorAll('#entriesContainer [aria-label]')].find(el => el.getAttribute('aria-label') === label) || null;
          }
          if (back && document.contains(back) && visible(back)) back.focus({ preventScroll: true });
        }
      }).observe(bd, { attributes: true, attributeFilter: ['class'] });
    });

    // capture phase: act on the topmost dialog before the older "close everything" handlers run
    document.addEventListener('keydown', e => {
      const open = [...document.querySelectorAll('.modal-backdrop:not(.hidden)')].pop();
      if (!open) return;
      if (e.key === 'Escape') {
        const close = open.querySelector('.modal-close');
        if (close) { e.stopImmediatePropagation(); close.click(); }
      } else if (e.key === 'Tab') {
        const items = [...open.querySelectorAll(FOCUSABLE)].filter(visible);
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || !open.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !open.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
      }
    }, true);
  }

  // Entry cards are clickable divs: make them reachable and operable from the keyboard.
  function makeCardsAccessible(root) {
    root.querySelectorAll('[onclick^="openModal("]').forEach(el => {
      el.tabIndex = 0;
      el.setAttribute('role', 'group');
      const t = (el.querySelector('.entry-title, .compact-title, .grid-title, .card-title, .link-title') || el).textContent.trim().replace(/\s+/g, ' ').slice(0, 80);
      el.setAttribute('aria-label', t + ' — press Enter to edit');
    });
  }

  document.getElementById('entriesContainer')?.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[onclick^="openModal("]')) { e.preventDefault(); e.target.click(); }
  });

  labelControls();
  setupDialogs();
