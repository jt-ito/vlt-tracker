  // ── Themed dialogs ──────────────────────────────────────────────────────────
  // Replacements for the browser's confirm(), prompt() and alert(). The markup lives in
  // index.html (#uiDialog) so a11y.js gives it focus handling, a Tab trap and Escape for free.
  //   await askConfirm(message, { title, confirmLabel, danger })  -> true | false
  //   await askText(message, { title, value, confirmLabel })      -> string | null
  //   await showMessage(message, { title })
  // Messages are set with textContent, so they are safe to build from user data.

  let _dlgDone = null;

  function _dlgOpen(mode, message, { title = '', confirmLabel = 'OK', danger = false, value = '' } = {}) {
    if (_dlgDone) uiDialogClose(mode === 'text' ? null : false); // a newer dialog replaces an open one
    const $ = id => document.getElementById(id);
    $('uiDialogTitle').textContent = title || (mode === 'text' ? 'Enter a value' : mode === 'notice' ? 'Notice' : 'Please confirm');
    $('uiDialogMsg').textContent = message;
    const input = $('uiDialogInput');
    input.classList.toggle('hidden', mode !== 'text');
    input.value = mode === 'text' ? value : '';
    const ok = $('uiDialogOk');
    ok.textContent = confirmLabel;
    ok.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
    $('uiDialogCancel').classList.toggle('hidden', mode === 'notice');
    $('uiDialog').dataset.mode = mode;
    $('uiDialog').classList.remove('hidden');
    return new Promise(resolve => {
      _dlgDone = resolve;
      // a11y.js focuses the first field after a tick; for a destructive prompt start on Cancel
      setTimeout(() => {
        if (mode === 'text') { input.focus(); input.select(); }
        else if (danger) $('uiDialogCancel').focus();
        else ok.focus();
      }, 60);
    });
  }

  function uiDialogClose(result) {
    document.getElementById('uiDialog').classList.add('hidden');
    const done = _dlgDone;
    _dlgDone = null;
    if (done) done(result);
  }

  // OK button and Enter in the text field
  function uiDialogAccept() {
    const mode = document.getElementById('uiDialog').dataset.mode;
    uiDialogClose(mode === 'text' ? document.getElementById('uiDialogInput').value : mode === 'notice' ? undefined : true);
  }
  // Cancel button, the X, and Escape (a11y.js clicks the X)
  function uiDialogCancel() {
    const mode = document.getElementById('uiDialog').dataset.mode;
    uiDialogClose(mode === 'text' ? null : mode === 'notice' ? undefined : false);
  }

  const askConfirm = (message, opts) => _dlgOpen('confirm', message, { confirmLabel: 'Confirm', ...opts });
  const askText = (message, opts) => _dlgOpen('text', message, { confirmLabel: 'OK', ...opts });
  const showMessage = (message, opts) => _dlgOpen('notice', message, { confirmLabel: 'OK', ...opts });

  document.getElementById('uiDialogInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); uiDialogAccept(); }
  });
