/* mountain.js — Practice "course folders" view.
   Folders in course order, first topic at the top, each expanding to a table
   of its problems and readings. Nothing is locked.

   The file, window.MTN and config/mountain keep their old "mountain" names so
   the saved route, firestore.rules and the audit log all keep working.

   DESIGN CONSTRAINTS (why this file is additive-only):
   - Never rewrites practice.js. It wraps three globals (buildPracticeSidebar,
     renderFolderProblem, showDifficultyRating) once they exist.
   - Styles live in css/webwork.css (.cf-*), colours in styles.css :root.
   - No new persisted Firestore fields, so firebase.js whitelists are untouched.

   Debugging: MTN.diag() · MTN.sections() · window.MTN_DEBUG = false to silence.
*/

(function () {
  'use strict';

  const LOG = '[mountain]';
  const MOUNTAIN_BUILD_TAG = 'mtn-2026-12-22-ratingfix';
  if (window.MTN_DEBUG === undefined) window.MTN_DEBUG = true;
  function mtndbg(...a) { if (window.MTN_DEBUG) console.log(LOG, ...a); }
  console.log('[BUILD] mountain.js loaded — build tag:', MOUNTAIN_BUILD_TAG);
  window._mtnSolved = window._mtnSolved || new Set();  // session solves

  // ── Progress signal ─────────────────────────────────────────────────
  // A problem counts as solved if ANY of these are true:
  //   • solved this session (captured via showDifficultyRating wrapper)
  //   • the user answered the after-solve difficulty prompt (diffRatings)
  //   • an assignment attemptLog entry for it is marked correct
  function solvedSet() {
    const s = new Set(window._mtnSolved);
    const u = window.DB?.users?.[window.S?.user];
    if (u) {
      // probRatings is deliberately NOT a signal: those stars can be clicked
      // without solving. diffRatings only appears after a correct answer.
      if (u.diffRatings && typeof u.diffRatings === 'object') {
        Object.keys(u.diffRatings).forEach(pid => s.add(pid));
      }
      if (Array.isArray(u.attemptLog)) {
        u.attemptLog.forEach(e => { if (e && e.correct && e.probId) s.add(e.probId); });
      }
    }
    return s;
  }

  // ── Solve hook ──────────────────────────────────────────────────────
  // Called by practice.js the moment a problem is answered correctly, for
  // EVERY user. Previously the trail's only live signal was the
  // showDifficultyRating wrapper below, which practice.js gates behind
  // `!isAdmin` — so admins never advanced at all — and which is a UI side
  // effect rather than a solve event. This is the primary hook now; the
  // wrapper is kept as a harmless backstop.
  window.onProblemSolved = function onProblemSolved(probId, prob) {
    if (!probId) { console.warn(LOG, 'onProblemSolved called with no probId'); return; }
    window._mtnSolved.add(probId);
    console.log(LOG, 'solve recorded:', probId, (prob && prob.title) || '',
      '· session solves:', window._mtnSolved.size);

    // Warn if this problem isn't on the trail at all — a solve that can never
    // light a peak (problem disabled, or in no folder).
    const onTrail = (window.DB?.folders || []).some(f =>
      (f.problemIds || []).includes(probId));
    if (!onTrail) {
      console.warn(LOG, 'solved problem', probId, 'is not in any folder — ' +
        'it has no row in the course order and progress will not change.');
    }

    // Repaint only if the trail itself is what's on screen — never yank a
    // student out of the problem card they just solved.
    if (document.getElementById('cf-index')) window.renderMountain();
    else renderNums();
  };

  // ── Read-tracking for waypoints (blog posts on the trail) ───────────
  // Deliberately localStorage, not Firestore: adding a user field would mean
  // touching the sanitizeUser / saveUserOnly whitelists in firebase.js, and a
  // "have I read this note" flag does not justify that risk. Worst case a
  // student sees a note as unread on a new device.
  const READ_KEY = 'mtn_read_posts';
  function readPosts() {
    try {
      const raw = JSON.parse(localStorage.getItem(READ_KEY) || '[]');
      return new Set(Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : []);
    } catch (e) { return new Set(); }
  }
  function markRead(postId) {
    try {
      const s = readPosts(); s.add(postId);
      localStorage.setItem(READ_KEY, JSON.stringify([...s]));
      console.log(LOG, 'waypoint marked read:', postId, '· total read:', s.size);
    } catch (e) { console.warn(LOG, 'markRead failed', e); }
  }

  // ── Authored structure store (config/mountain) ──────────────────────
  // null  = not loaded yet, or no authored structure exists → derived mode
  // array = authored node list, index 0 = start of the course
  window._mtnStructure = window._mtnStructure || null;
  let _structLoaded = false;

  // Lazily pull setDoc/getDoc off the same CDN module firebase.js already
  // imported. It is in the browser module cache, so this is not a new fetch —
  // and it means mountain.js can persist config/mountain without firebase.js
  // needing a new export.
  async function fsMod() {
    return import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');
  }

  // Defensive: never trust the doc's shape. A malformed node is dropped, not
  // rendered — the same posture as the blogCategories read in firebase.js.
  function sanitizeStructure(raw) {
    if (!Array.isArray(raw)) return null;
    const KINDS = ['problem', 'post', 'folder', 'milestone'];
    const out = [];
    raw.forEach((n, i) => {
      if (!n || typeof n !== 'object') { console.warn(LOG, 'dropping non-object node at', i); return; }
      if (!KINDS.includes(n.kind)) { console.warn(LOG, 'dropping node with unknown kind:', n.kind); return; }
      if (n.kind !== 'milestone' && typeof n.refId !== 'string') {
        console.warn(LOG, 'dropping', n.kind, 'node with no refId at', i); return;
      }
      out.push({
        id:    typeof n.id === 'string' ? n.id : `n_${i}_${Math.random().toString(36).slice(2, 7)}`,
        kind:  n.kind,
        refId: typeof n.refId === 'string' ? n.refId : null,
        fid:   typeof n.fid === 'string' ? n.fid : null,
        label: typeof n.label === 'string' ? n.label.replace(/<[^>]*>/g, '').slice(0, 80) : '',
      });
    });
    return out;
  }

  async function loadStructure(force) {
    if (_structLoaded && !force) return window._mtnStructure;
    try {
      const { doc, getDoc } = await fsMod();
      const db = window._getFirestoreDb?.();
      if (!db) { console.warn(LOG, 'no Firestore db — staying in derived mode'); return null; }
      const snap = await getDoc(doc(db, 'config', 'mountain'));
      _structLoaded = true;
      if (!snap.exists()) {
        window._mtnStructure = null;
        console.log(LOG, 'no config/mountain doc — DERIVED mode (folder order)');
        return null;
      }
      const clean = sanitizeStructure(snap.data().nodes);
      window._mtnStructure = (clean && clean.length) ? clean : null;
      console.log(LOG, 'structure loaded — AUTHORED mode ·', clean ? clean.length : 0, 'nodes',
        '· updated', snap.data().updatedAt ? new Date(snap.data().updatedAt).toLocaleString() : '(unknown)');
      return window._mtnStructure;
    } catch (e) {
      _structLoaded = true;
      console.warn(LOG, 'structure read failed (' + (e.code || e.message) + ') — falling back to DERIVED mode');
      window._mtnStructure = null;
      return null;
    }
  }

  async function saveStructure(nodes) {
    if (!window.S?.isAdmin) { console.warn(LOG, '[security] saveStructure blocked — not admin'); return false; }
    const clean = sanitizeStructure(nodes) || [];
    try {
      const { doc, setDoc } = await fsMod();
      const db = window._getFirestoreDb();
      await setDoc(doc(db, 'config', 'mountain'), {
        nodes: clean, version: 1, updatedAt: Date.now(), updatedBy: window.S.user || '',
      }, { merge: false });
      window._mtnStructure = clean.length ? clean : null;
      _structLoaded = true;
      console.log(LOG, 'structure saved ·', clean.length, 'nodes');
      return true;
    } catch (e) {
      console.error(LOG, 'saveStructure failed:', e.code, e.message);
      return false;
    }
  }

  async function clearStructure() {
    if (!window.S?.isAdmin) { console.warn(LOG, '[security] clearStructure blocked'); return false; }
    try {
      const { doc, deleteDoc } = await fsMod();
      await deleteDoc(doc(window._getFirestoreDb(), 'config', 'mountain'));
      window._mtnStructure = null;
      _structLoaded = true;
      console.log(LOG, 'structure cleared — back to DERIVED mode');
      return true;
    } catch (e) {
      console.error(LOG, 'clearStructure failed:', e.code, e.message);
      return false;
    }
  }

  // ── Diagnostics ─────────────────────────────────────────────────────
  // MTN.diag() in the console: shows exactly which signals mark each peak
  // solved, so a "why isn't this lit?" question is answerable in one call.
  window.MTN = {
    tag: MOUNTAIN_BUILD_TAG,
    sections: () => groupNodes(orderedNodes()),
    loadStructure, saveStructure, clearStructure, sanitizeStructure,
    resolve: (s) => resolveStructure(s || window._mtnStructure || []),
    derived: derivedNodes,
    get structure() { return window._mtnStructure; },
    get mode() { return window._mtnStructure ? 'authored' : 'derived'; },
    readPosts: () => [...readPosts()],
    // Which nodes exist in the DB but are NOT anywhere on the authored trail.
    // The single most useful thing to check after editing structure.
    orphans() {
      if (!window._mtnStructure) return { note: 'derived mode — every enabled problem is on the trail by definition' };
      const placed = new Set();
      window._mtnStructure.forEach(n => {
        if (n.kind === 'problem' || n.kind === 'post') placed.add(n.refId);
        if (n.kind === 'folder') {
          const f = (window.DB?.folders || []).find(x => x.id === n.refId);
          (f?.problemIds || []).forEach(pid => placed.add(pid));
        }
      });
      const probs = (window.DB?.problems || []).filter(p => p.enabled !== false && !placed.has(p.id));
      const posts = (window.DB?.posts || []).filter(p => p.status !== 'draft' && !placed.has(p.id));
      console.group(LOG + ' orphans');
      console.log('unplaced problems:', probs.length, probs.map(p => p.title));
      console.log('unplaced posts:', posts.length, posts.map(p => p.title));
      console.groupEnd();
      return { problems: probs, posts };
    },
    diag() {
      const u = window.DB?.users?.[window.S?.user];
      const alog = Array.isArray(u?.attemptLog) ? u.attemptLog : [];
      const src = {
        session: [...window._mtnSolved],
        diffRatings: Object.keys(u?.diffRatings || {}),
        probRatings: Object.keys(u?.probRatings || {}),
        attemptLogCorrect: [...new Set(alog.filter(e => e && e.correct && e.probId).map(e => e.probId))],
        attemptLogPracticeCorrect: [...new Set(alog.filter(e => e && e.correct && e.probId && !e.assignId).map(e => e.probId))],
      };
      const solved = solvedSet();
      const nodes = orderedNodes().filter(n => n.kind === 'prob');
      console.group(LOG + ' diag');
      console.log('user:', window.S?.user, '· admin:', !!window.S?.isAdmin);
      console.log('solved signal sources:', src);
      console.log('peaks:', nodes.length, '· lit:', nodes.filter(n => solved.has(n.prob.id)).length);
      const ghosts = [...solved].filter(id => !nodes.some(n => n.prob.id === id));
      if (ghosts.length) console.warn('solved ids with no peak on the trail:', ghosts);
      if (!src.attemptLogPracticeCorrect.length && src.session.length) {
        console.warn('session solves exist but NOTHING is persisted for practice ' +
          'problems — the trail will reset on reload. (Practice solves must reach ' +
          'attemptLog via logAttempt.)');
      }
      console.table(nodes.map(n => ({
        title: n.prob.title, id: n.prob.id, folder: n.folder.name,
        lit: solved.has(n.prob.id),
      })));
      console.groupEnd();
      return { solved: [...solved], sources: src };
    },
  };

  // ── Node resolution ─────────────────────────────────────────────────
  // Two modes:
  //   AUTHORED — config/mountain exists. The admin's node list is expanded
  //              into render nodes. Posts and milestones can sit anywhere.
  //   DERIVED  — no config/mountain. Original behaviour: folder order, every
  //              enabled problem, no posts. This is the safety net, so the
  //              trail keeps working if the doc is missing or unreadable.
  // Either way index 0 = start of the course (rendered at the TOP).

  function _probById(id)   { return (window.DB?.problems || []).find(p => p.id === id); }
  function _postById(id)   { return (window.DB?.posts    || []).find(p => p.id === id); }
  function _folderById(id) { return (window.DB?.folders  || []).find(f => f.id === id); }

  function resolveStructure(struct) {
    const out = [];
    const missing = [];
    (struct || []).forEach(n => {
      if (n.kind === 'folder') {
        const f = _folderById(n.refId);
        if (!f) { missing.push(`folder ${n.refId}`); return; }
        const probs = (f.problemIds || []).map(_probById).filter(p => p && p.enabled !== false);
        if (!probs.length) return;              // empty folder = no camp marker
        out.push({ kind: 'camp', label: f.name, count: probs.length, icon: 'ti-flag', nid: n.id });
        probs.forEach(p => out.push({ kind: 'prob', prob: p, folder: f, nid: `${n.id}:${p.id}` }));

      } else if (n.kind === 'problem') {
        const p = _probById(n.refId);
        if (!p) { missing.push(`problem ${n.refId}`); return; }
        if (p.enabled === false) return;        // disabled problems stay hidden
        const f = (n.fid && _folderById(n.fid)) ||
                  (window.DB?.folders || []).find(x => (x.problemIds || []).includes(p.id)) ||
                  { id: '', name: 'Other problems' };
        out.push({ kind: 'prob', prob: p, folder: f, nid: n.id });

      } else if (n.kind === 'post') {
        const post = _postById(n.refId);
        if (!post) { missing.push(`post ${n.refId}`); return; }
        // Drafts are visible to admins only — same rule as the blog list.
        if (post.status === 'draft' && !window.S?.isAdmin) return;
        out.push({ kind: 'post', post, nid: n.id });

      } else if (n.kind === 'milestone') {
        out.push({ kind: 'camp', label: n.label || 'Milestone', count: 0, icon: 'ti-map-pin',
                   milestone: true, nid: n.id });
      }
    });
    if (missing.length) {
      console.warn(LOG, 'structure references', missing.length,
        'item(s) that no longer exist — skipped:', missing);
    }
    return out;
  }

  function orderedNodes() {
    const struct = window._mtnStructure;
    if (struct && struct.length) {
      const nodes = resolveStructure(struct);
      const peaks = nodes.filter(n => n.kind === 'prob').length;
      const ways  = nodes.filter(n => n.kind === 'post').length;
      console.log(LOG, `orderedNodes [AUTHORED]: ${peaks} peaks · ${ways} waypoints · ${struct.length} authored nodes`);
      return nodes;
    }
    console.log(LOG, 'orderedNodes [DERIVED]: no authored structure, using folder order');
    return derivedNodes();
  }

  // Original folder-order derivation. Also used by the editor's "Seed from
  // current trail" button, so the admin starts from what students see today.
  function derivedNodes() {
    const folders = (window.DB?.folders || []).filter(f =>
      (f.problemIds || []).some(pid => {
        const p = window.DB.problems.find(pr => pr.id === pid);
        return p && p.enabled !== false;
      })
    );
    const nodes = [];
    folders.forEach(f => {
      const probs = (f.problemIds || [])
        .map(pid => window.DB.problems.find(pr => pr.id === pid))
        .filter(p => p && p.enabled !== false);
      if (!probs.length) return;
      nodes.push({ kind: 'camp', label: f.name, count: probs.length, icon: 'ti-flag', folder: f });
      probs.forEach(p => nodes.push({ kind: 'prob', prob: p, folder: f }));
    });
    const probNodes = nodes.filter(n => n.kind === 'prob');
    const counts = {};
    probNodes.forEach(n => { counts[n.prob.id] = (counts[n.prob.id] || 0) + 1; });
    const dups = Object.entries(counts).filter(([, c]) => c > 1);
    console.log(LOG, 'derivedNodes:', probNodes.length, 'peaks across', folders.length, 'folders');
    if (dups.length) {
      console.log(LOG, dups.length + ' problem(s) appear in multiple folders — each shows once per folder:',
        dups.map(([id, c]) => {
          const t = window.DB.problems.find(p => p.id === id);
          return `${t ? t.title : id} ×${c}`;
        }));
    }
    return nodes;
  }

  // ── Course folders (main render) ────────────────────────────────────
  // Turns the flat node list into ordered sections, top = start of course:
  //   {type:'mile',  label}            milestone heading
  //   {type:'group', key, label, items} one collapsible folder
  // Loose problems (placed individually by the admin) join the folder above
  // when they belong to it, otherwise they open a section for their own folder.
  function groupNodes(nodes) {
    const out = [];
    let cur = null;
    let intro = [];                      // notes placed before any folder
    const open = (label, folder, key) => {
      cur = { type: 'group', key, label, folder, items: intro };
      intro = [];
      out.push(cur);
    };
    const flushIntro = () => { if (intro.length) open('Reading', null, 'read:' + intro[0].post.id); };

    nodes.forEach((n, i) => {
      if (n.kind === 'camp' && n.milestone) {
        flushIntro();
        cur = null;
        out.push({ type: 'mile', label: n.label });
      } else if (n.kind === 'camp') {
        const f = n.folder || nodes[i + 1]?.folder || null;
        open(n.label, f, 'camp:' + (n.nid || f?.id || i));
      } else if (n.kind === 'post') {
        (cur ? cur.items : intro).push(n);
      } else {
        const fits = cur && ((cur.folder?.problemIds || []).includes(n.prob.id) || cur.folder?.id === n.folder.id);
        if (!fits) open(n.folder.name, n.folder, 'loose:' + (n.nid || n.prob.id));
        cur.items.push(n);
      }
    });
    flushIntro();
    return out;
  }

  function enabledIds(folder) {
    return (folder?.problemIds || []).filter(pid => {
      const p = _probById(pid);
      return p && p.enabled !== false;
    });
  }

  const _openState = new Map();          // folder key → open?, for this session

  window.renderMountain = function renderMountain(focusProbId) {
    const main = document.getElementById('practice-main');
    if (!main) { console.warn(LOG, 'no #practice-main'); return; }

    const nodes = orderedNodes();
    const solved = solvedSet();
    const read = readPosts();
    const sections = groupNodes(nodes);
    const probNodes = nodes.filter(n => n.kind === 'prob');
    const total = probNodes.length;
    const done = probNodes.filter(n => solved.has(n.prob.id)).length;
    const next = probNodes.find(n => !solved.has(n.prob.id)) || null;
    mtndbg('render:', sections.length, 'sections ·', `${done}/${total} solved · next =`, next ? next.prob.title : '(all done)');

    if (!nodes.length) {
      main.innerHTML = '<div class="cf-empty">No problems yet. Check back soon.</div>';
      return;
    }

    const row = (n, i, folder) => {
      if (n.kind === 'post') {
        const isRead = read.has(n.post.id);
        return `<tr><td class="cf-c-num"><i class="ti ti-file-text" aria-label="Reading"></i></td>
          <td><button type="button" class="cf-link" data-postid="${escHtml(n.post.id)}">${escHtml(n.post.title)}</button>${n.post.status === 'draft' ? ' <span class="pill pill-warn">draft</span>' : ''}</td>
          <td class="cf-c-status ${isRead ? 'is-done' : 'is-todo'}">${isRead ? 'Read' : 'Not read'}</td></tr>`;
      }
      const ok = solved.has(n.prob.id);
      const pos = enabledIds(folder).indexOf(n.prob.id);
      return `<tr><td class="cf-c-num">${(pos >= 0 ? pos : i) + 1}</td>
        <td><button type="button" class="cf-link" data-fid="${escHtml(n.folder.id)}" data-pid="${escHtml(n.prob.id)}">${escHtml(n.prob.title)}</button></td>
        <td class="cf-c-status ${ok ? 'is-done' : 'is-todo'}">${ok ? 'Solved' : 'Not solved'}</td></tr>`;
    };

    const html = sections.map(s => {
      if (s.type === 'mile') return `<h2 class="cf-mile">${escHtml(s.label)}</h2>`;
      const probs = s.items.filter(n => n.kind === 'prob');
      const nDone = probs.filter(n => solved.has(n.prob.id)).length;
      const focus = focusProbId && probs.some(n => n.prob.id === focusProbId);
      const isOpen = focus || (_openState.has(s.key) ? _openState.get(s.key) : s.items.includes(next));
      return `<details class="cf-folder" data-key="${escHtml(s.key)}" ${isOpen ? 'open' : ''} ${focus ? 'data-focus' : ''}>
        <summary>
          <span class="cf-ico" aria-hidden="true"><i class="ti ti-folder"></i><i class="ti ti-folder-open"></i></span>
          <span class="cf-name">${escHtml(s.label)}</span>
          ${probs.length ? `<span class="cf-count ${nDone === probs.length ? 'is-done' : ''}">${nDone} of ${probs.length} solved</span>` : ''}
        </summary>
        <table class="cf-table">
          <thead><tr><th class="cf-c-num">#</th><th>Name</th><th class="cf-c-status">Status</th></tr></thead>
          <tbody>${s.items.map((n, i) => row(n, i, s.folder)).join('')}</tbody>
        </table>
      </details>`;
    }).join('');

    main.innerHTML = `<div class="cf-wrap" id="cf-index">
      <div class="cf-head">
        <div>
          <h1 class="cf-title">Practice Problems</h1>
          <div class="cf-sub">${done} of ${total} solved</div>
        </div>
        ${next ? `<button type="button" class="btn btn-accent" id="cf-continue">${done ? 'Continue' : 'Start'}: ${escHtml(next.prob.title)}</button>` : ''}
      </div>
      ${html}
    </div>`;

    // addEventListener, not inline — per the codebase's XSS posture
    main.querySelectorAll('.cf-folder').forEach(d => d.addEventListener('toggle', () =>
      _openState.set(d.getAttribute('data-key'), d.open)));
    main.querySelectorAll('[data-pid]').forEach(b => b.addEventListener('click', () =>
      openProblem(b.getAttribute('data-fid'), b.getAttribute('data-pid'))));
    main.querySelectorAll('[data-postid]').forEach(b => b.addEventListener('click', () =>
      openWaypoint(b.getAttribute('data-postid'))));
    main.querySelector('#cf-continue')?.addEventListener('click', () => openProblem(next.folder.id, next.prob.id));
    if (focusProbId) main.querySelector('[data-focus]')?.scrollIntoView({ block: 'nearest' });
  };

  // ── Open a problem from a folder ────────────────────────────────────
  function openProblem(folderId, probId) {
    mtndbg('open problem', { folderId, probId });
    if (typeof window.loadFolderPractice !== 'function') {
      console.warn(LOG, 'loadFolderPractice missing — cannot open problem');
      return;
    }
    if (_folderById(folderId)) {
      window.loadFolderPractice(folderId, probId, null);
    } else {
      // Placed on the route but filed in no folder: open it on its own.
      const p = _probById(probId);
      if (!p) { console.warn(LOG, 'problem not found:', probId); return; }
      window.S.activeFolderId = null;
      window.S.folderProblems = [window.genAuthoredVariant(p)];
      window.S.folderIdx = 0;
      window.renderFolderProblem();
    }
    window.scrollTo(0, 0);
  }

  // Replaces the classic progress header with Previous / Problem List / Next
  // and numbered links. The problem card itself is untouched practice.js output.
  function decorateProblemPage() {
    const pane = document.querySelector('#practice-main .practice-pane');
    if (!pane) return;
    const probs = window.S.folderProblems || [];
    const idx = window.S.folderIdx;
    const folder = _folderById(window.S.activeFolderId);
    const head = pane.querySelector('.topic-title')?.parentElement;
    pane.querySelector('.prob-progress')?.remove();

    const nav = document.createElement('div');
    nav.id = 'cf-setnav';
    nav.style.cssText = 'display:flex;flex-direction:column;gap:12px';
    nav.innerHTML = `
      <div>
        ${folder ? `<div class="cf-crumb">${escHtml(folder.name)}</div>` : ''}
        <h1 class="cf-title">Problem ${idx + 1}</h1>
      </div>
      <div class="cf-nav">
        <button type="button" class="btn" data-go="-1" ${idx <= 0 ? 'disabled' : ''}>Previous</button>
        <button type="button" class="btn" data-go="list">Problem List</button>
        <button type="button" class="btn" data-go="1" ${idx >= probs.length - 1 ? 'disabled' : ''}>Next</button>
      </div>
      <div class="cf-nums" id="cf-nums"></div>`;
    if (head) head.replaceWith(nav); else pane.prepend(nav);
    nav.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => {
      const go = b.getAttribute('data-go');
      if (go === 'list') window.renderMountain(probs[idx]?.id);
      else window.folderNav(Number(go));
    }));
    renderNums();
  }

  function renderNums() {
    const host = document.getElementById('cf-nums');
    if (!host) return;
    const solved = solvedSet();
    host.innerHTML = (window.S.folderProblems || []).map((p, i) => {
      const ok = solved.has(p.id), here = i === window.S.folderIdx;
      return `<button type="button" class="cf-num ${ok ? 'is-done' : ''} ${here ? 'is-current' : ''}" data-i="${i}"
        ${here ? 'aria-current="page"' : ''} title="${escHtml(p.title)}"
        aria-label="Problem ${i + 1}: ${escHtml(p.title)}${ok ? ' (solved)' : ''}">${i + 1}${ok ? ' ✓' : ''}</button>`;
    }).join('');
    host.querySelectorAll('.cf-num').forEach(b => b.addEventListener('click', () => {
      window.S.folderIdx = Number(b.getAttribute('data-i'));
      window.renderFolderProblem();
    }));
  }

  // ── Open a blog post from a waypoint ────────────────────────────────
  // Routes through the existing blog view rather than rendering post content
  // inline, so comments, MathJax typesetting and category pills all keep
  // working with zero duplication.
  function openWaypoint(postId) {
    console.log(LOG, 'open waypoint', postId);
    const post = (window.DB?.posts || []).find(p => p.id === postId);
    if (!post) { console.warn(LOG, 'waypoint post not found:', postId); return; }
    markRead(postId);
    if (typeof window.showView !== 'function' || typeof window.openBlogPost !== 'function') {
      console.warn(LOG, 'showView/openBlogPost missing — cannot open waypoint');
      return;
    }
    window.showView('blog');
    // Matches the deferral home.js already uses: the blog view needs a tick to
    // finish rendering its list before the single-post view can take over.
    setTimeout(() => window.openBlogPost(postId), 50);
  }

  // Called from app.js showView('practice').
  window.enterPracticeView = function enterPracticeView() {
    const css = getComputedStyle(document.documentElement).getPropertyValue('--webwork-css-build').trim();
    console.log(LOG, 'enterPracticeView · build', MOUNTAIN_BUILD_TAG, '· css', css || 'MISSING — css/webwork.css did not load');
    window.renderMountain();        // paint immediately from whatever we have
    // Then fetch the authored structure (once per session) and repaint. Painting
    // first means a slow/failed read never leaves the student on a blank pane.
    if (!_structLoaded) {
      loadStructure().then(st => {
        if (st && document.getElementById('cf-index')) {
          mtndbg('repainting with authored structure');
          window.renderMountain();
        }
      });
    }
  };

  // ── Wrap existing globals once they exist ───────────────────────────
  function installWrappers() {
    // buildPracticeSidebar runs whenever folders change. The sidebar is hidden
    // now, so use the call as the signal to repaint the folder list.
    if (typeof window.buildPracticeSidebar === 'function' && !window.buildPracticeSidebar._mtnWrapped) {
      const orig = window.buildPracticeSidebar;
      window.buildPracticeSidebar = function () {
        const r = orig.apply(this, arguments);
        try {
          if (document.getElementById('cf-index')) window.renderMountain();
        } catch (e) { console.warn(LOG, 'sidebar wrap error', e); }
        return r;
      };
      window.buildPracticeSidebar._mtnWrapped = true;
      console.log(LOG, 'wrapped buildPracticeSidebar');
    }

    // renderFolderProblem paints a single problem. Swap in our page header.
    if (typeof window.renderFolderProblem === 'function' && !window.renderFolderProblem._mtnWrapped) {
      const orig = window.renderFolderProblem;
      window.renderFolderProblem = function () {
        const r = orig.apply(this, arguments);
        try {
          decorateProblemPage();
        } catch (e) { console.warn(LOG, 'folder-problem wrap error', e); }
        return r;
      };
      window.renderFolderProblem._mtnWrapped = true;
      console.log(LOG, 'wrapped renderFolderProblem');
    }

    // showDifficultyRating fires exactly when a practice problem is solved.
    // Use it to record a session solve so the trail updates without a refresh.
    if (typeof window.showDifficultyRating === 'function' && !window.showDifficultyRating._mtnWrapped) {
      const orig = window.showDifficultyRating;
      window.showDifficultyRating = function (probId) {
        try {
          if (probId) {
            window._mtnSolved.add(probId);
            console.log(LOG, 'session solve recorded:', probId,
              '(total session solves:', window._mtnSolved.size + ')');
          }
        } catch (e) { console.warn(LOG, 'solve-capture error', e); }
        return orig.apply(this, arguments);
      };
      window.showDifficultyRating._mtnWrapped = true;
      console.log(LOG, 'wrapped showDifficultyRating');
    }

    return !!(window.buildPracticeSidebar?._mtnWrapped &&
              window.renderFolderProblem?._mtnWrapped &&
              window.showDifficultyRating?._mtnWrapped);
  }

  // Poll until practice.js has defined its globals (parallel load = no order
  // guarantee), then install wrappers. Give up quietly after ~5s.
  let tries = 0;
  (function waitForPractice() {
    if (installWrappers()) {
      console.log(LOG, 'all wrappers installed');
      return;
    }
    if (++tries > 100) {
      const missing = ['buildPracticeSidebar', 'renderFolderProblem', 'showDifficultyRating']
        .filter(n => typeof window[n] !== 'function');
      console.warn(LOG, 'gave up waiting for practice.js globals after', tries,
        'tries · still missing:', missing.length ? missing : '(none — already wrapped?)');
      return;
    }
    setTimeout(waitForPractice, 50);
  })();

  console.log(LOG, 'module loaded');
})();
