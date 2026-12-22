/* clearstudents.js — Admin tool: remove all student accounts at semester end.

   Adds a card to Admin → User management. Order is enforced:
   load list → download backup → type DELETE <n> → delete.

   - Admins and the signed-in user are never listed, and each account is read
     again immediately before deletion, so someone promoted since the list was
     loaded is skipped.
   - Deletion goes through the existing deleteUserAccount Cloud Function
     (profile + login). There is no undo; the backup restores data, not logins.
   - Additive only: firebase.js and index.html are untouched.

   Debugging: CLRS.diag() · window.CLRS_DEBUG = false to silence. */
(function () {
  'use strict';

  const CLEARSTUDENTS_BUILD_TAG = 'clrs-2026-12-22-a';
  if (window.CLRS_DEBUG === undefined) window.CLRS_DEBUG = true;
  function clrsdbg(...a) { if (window.CLRS_DEBUG) console.log('[clear-students]', ...a); }
  console.log('[BUILD] clearstudents.js loaded — build tag:', CLEARSTUDENTS_BUILD_TAG);

  let _students = [];        // [{ uid, data }] raw docs: sanitizeUser drops manualGrades
  let _picked = new Set();   // uids to delete
  let _backedUp = '';        // selection the last backup covered
  let _running = false;
  let _gradeCols = null;     // config/manualGradeCols, so backed-up grades keep their names

  const fsMod = () => import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');
  const el = id => document.getElementById(id);
  const selKey = () => [..._picked].sort().join('|');
  // Any truthy isAdmin counts as admin: a malformed flag must protect, not expose.
  const isProtected = (uid, data) => !!data.isAdmin || uid === window.S.uid;
  const lastSeen = d => Math.max(0,
    ...(Array.isArray(d.attemptLog) ? d.attemptLog : []).map(e => Number(e?.ts) || 0),
    ...Object.values(d.assignSubmissions || {}).flatMap(a => Object.values(a || {})).map(s => Number(s?.timestamp) || 0));

  function status(msg, bad) {
    const s = el('clrs-status');
    if (s) { s.textContent = msg; s.style.color = bad ? 'var(--red)' : 'var(--text2)'; }
  }

  function installCard() {
    const tab = el('atab-users');
    if (!tab || el('clrs-card')) return !!tab;
    const card = document.createElement('div');
    card.className = 'section-card';
    card.id = 'clrs-card';
    card.style.cssText = 'max-width:760px;margin-top:16px';
    card.innerHTML = `
      <h4><i class="ti ti-users-minus"></i> Clear students (end of semester)</h4>
      <p style="font-size:13px;color:var(--text2);margin-bottom:10px">Deletes each selected student's login, grades and progress. Admins are never included. This can't be undone.</p>
      <button class="btn btn-sm" id="clrs-load">Load student list</button>
      <div id="clrs-body" class="hidden" style="margin-top:12px">
        <div id="clrs-list" style="max-height:320px;overflow:auto;border:1px solid var(--border)"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px">
          <button class="btn btn-sm btn-accent" id="clrs-backup">1. Download backup</button>
          <input type="text" id="clrs-confirm" autocomplete="off" aria-label="Confirmation text" style="width:170px"/>
          <button class="btn btn-sm btn-red" id="clrs-go" disabled>3. Delete students</button>
        </div>
      </div>
      <div id="clrs-status" role="status" style="font-size:13px;margin-top:10px;white-space:pre-line"></div>`;
    tab.appendChild(card);
    el('clrs-load').addEventListener('click', load);
    el('clrs-backup').addEventListener('click', backup);
    el('clrs-confirm').addEventListener('input', sync);
    el('clrs-go').addEventListener('click', run);
    clrsdbg('card installed');
    return true;
  }

  function sync() {
    const n = _picked.size;
    const ready = n > 0 && _backedUp === selKey();
    el('clrs-confirm').placeholder = `2. Type DELETE ${n}`;
    el('clrs-confirm').disabled = _running || !ready;
    el('clrs-backup').disabled = _running || !n;
    el('clrs-load').disabled = _running;
    el('clrs-go').disabled = _running || !ready || el('clrs-confirm').value.trim() !== `DELETE ${n}`;
    el('clrs-go').textContent = `3. Delete ${n} student${n === 1 ? '' : 's'}`;
    el('clrs-list').querySelectorAll('input').forEach(i => { i.disabled = _running; });
  }

  async function load() {
    if (!window.S?.isAdmin || _running) { console.warn('[security] clear-students load blocked'); return; }
    status('Loading…');
    try {
      const { getDocs, getDoc, doc, collection } = await fsMod();
      const snap = await getDocs(collection(window._getFirestoreDb(), 'users'));
      const cols = await getDoc(doc(window._getFirestoreDb(), 'config', 'manualGradeCols'));
      _gradeCols = cols.exists() ? cols.data() : null;
      const all = snap.docs.map(d => ({ uid: d.id, data: d.data() }));
      _students = all.filter(u => !isProtected(u.uid, u.data));
      _picked = new Set(_students.map(u => u.uid));
      _backedUp = '';
      el('clrs-confirm').value = '';
      draw();
      el('clrs-body').classList.toggle('hidden', !_students.length);
      status(`${_students.length} students found. ${all.length - _students.length} admin accounts protected. Untick anyone you want to keep.`);
      clrsdbg('loaded', all.length, 'users ·', _students.length, 'students');
    } catch (e) {
      console.error('[clear-students] load failed:', e.code, e.message);
      status('Could not load students: ' + e.message, true);
    }
  }

  function draw() {
    const secs = window.DB.sections || [];
    const td = 'padding:6px 10px;border-bottom:1px solid var(--border)';
    el('clrs-list').innerHTML = `<table style="width:100%;border-collapse:collapse;font-size:13px"><tbody>${_students.map(u => {
      const sec = secs.filter(s => (s.studentUids || []).includes(u.uid)).map(s => s.name).join(', ');
      const t = lastSeen(u.data);
      return `<tr><td style="${td}"><label style="display:flex;gap:8px;align-items:center;margin:0;font-size:13px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--text)">
        <input type="checkbox" style="width:auto" data-uid="${escHtml(u.uid)}" ${_picked.has(u.uid) ? 'checked' : ''}/>${escHtml(u.data.username || u.uid)}</label></td>
        <td style="${td};color:var(--text3)">${escHtml(sec || 'No section')}</td>
        <td style="${td};color:var(--text3)">${t ? 'Last answer ' + escHtml(new Date(t).toLocaleDateString()) : 'No answers'}</td></tr>`;
    }).join('')}</tbody></table>`;
    el('clrs-list').querySelectorAll('input').forEach(i => i.addEventListener('change', () => {
      i.checked ? _picked.add(i.dataset.uid) : _picked.delete(i.dataset.uid);
      sync();
    }));
    sync();
  }

  function backup() {
    const users = _students.filter(u => _picked.has(u.uid));
    const blob = new Blob([JSON.stringify({
      exportedAt: new Date().toISOString(), build: CLEARSTUDENTS_BUILD_TAG,
      users, sections: window.DB.sections || [], assignments: window.DB.assignments || [],
      manualGradeCols: _gradeCols,
    }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `circuitspractice-students-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    _backedUp = selKey();
    sync();
    status(`Backup of ${users.length} students downloaded. Open it and check it before you continue.`);
    clrsdbg('backup created ·', users.length, 'users ·', blob.size, 'bytes');
  }

  const warnLeave = e => { e.preventDefault(); e.returnValue = ''; };

  async function run() {
    if (!window.S?.isAdmin || _running) { console.warn('[security] clear-students run blocked'); return; }
    if (_backedUp !== selKey() || el('clrs-confirm').value.trim() !== `DELETE ${_picked.size}`) return;
    const targets = _students.filter(u => _picked.has(u.uid));
    const gone = [], skipped = [], failed = [];
    _running = true; sync();
    window.addEventListener('beforeunload', warnLeave);
    try {
      const { doc, getDoc } = await fsMod();
      const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js');
      const call = httpsCallable(getFunctions(window._firebaseApp, 'us-central1'), 'deleteUserAccount');
      for (const [i, u] of targets.entries()) {
        const name = u.data.username || u.uid;
        status(`Deleting ${i + 1} of ${targets.length}. Keep this tab open.`);
        try {
          const now = await getDoc(doc(window._getFirestoreDb(), 'users', u.uid));
          if (!now.exists() || isProtected(u.uid, now.data())) { skipped.push(name); clrsdbg('skipped', name); continue; }
          await call({ targetUid: u.uid, targetUsername: name });
          gone.push(u.uid);
          clrsdbg('deleted', name);
        } catch (e) {
          failed.push(`${name}: ${e.message}`);
          console.error('[clear-students] FAILED', name, e.code, e.message);
        }
      }
      for (const s of (window.DB.sections || [])) {
        const keep = (s.studentUids || []).filter(id => !gone.includes(id));
        if (keep.length === (s.studentUids || []).length) continue;
        try { await window._setDoc('sections', s.id, { studentUids: keep }); s.studentUids = keep; }
        catch (e) { failed.push(`Section ${s.name}: ${e.message}`); console.error('[clear-students] section update failed', s.id, e); }
      }
    } catch (e) {
      failed.push(e.message);
      console.error('[clear-students] aborted:', e);
    } finally {
      _running = false;
      window.removeEventListener('beforeunload', warnLeave);
    }
    if (gone.length) Promise.resolve(window.logAdminAction?.('clear_students', { deleted: gone.length, skipped: skipped.length, failed: failed.length })).catch(() => {});
    gone.forEach(uid => { const u = _students.find(x => x.uid === uid); delete window.DB.users[u.data.username]; });
    window.renderUserMgmt?.(); window.renderAnalytics?.();
    await load();
    status(`${gone.length} students deleted.` +
      (skipped.length ? `\nSkipped (now admin or already gone): ${skipped.join(', ')}` : '') +
      (failed.length ? `\nFailed:\n${failed.join('\n')}` : ''), failed.length > 0);
  }

  window.CLRS = {
    tag: CLEARSTUDENTS_BUILD_TAG,
    diag: () => ({ students: _students.length, picked: _picked.size, backedUp: !!_backedUp && _backedUp === selKey(), running: _running }),
  };

  let tries = 0;
  (function wait() { if (!installCard() && ++tries < 100) setTimeout(wait, 50); })();
})();
