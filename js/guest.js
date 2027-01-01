/* guest.js — use the site without an account; signing in saves your progress.

   HOW IT WORKS
   - Nobody signed in → firebase.js calls startGuest(). It loads public content
     only and enters the app with a temporary in-memory user record.
   - Guest progress is never written anywhere. It clears on refresh.
   - Signing in or registering calls endGuest(), which adds the guest's solves
     to that account, so "sign in to save" keeps what was already done.
   - If the public reads are denied (rules below not published yet), visitors
     get the sign-in screen, exactly as before guest access existed.

   FIRESTORE RULES REQUIRED — paste inside
   match /databases/{database}/documents { ... }. Rules are OR'd together, so
   this only adds access; existing blocks stay as they are.

     // Guest access: public, read-only
     match /problems/{id} { allow read: if resource.data.enabled == true; }
     match /posts/{id}    { allow read: if resource.data.status == 'published'; }
     match /folders/{id}  { allow read: if true; }
     match /config/{id}   { allow read: if id in ['mountain', 'blogCategories']; }

   The queries in loadGuestData() must keep the matching where() filters:
   Firestore rejects a whole query that COULD return a forbidden doc.
   Disabled problems, drafts, assignments, the calendar, the announcement
   banner and comments stay signed-in only.

   Debugging: GUEST.diag() · window.GUEST_DEBUG = false to silence.
*/

(function () {
  'use strict';

  const GUEST_BUILD_TAG = 'guest-2027-01-01-a';
  if (window.GUEST_DEBUG === undefined) window.GUEST_DEBUG = true;
  function guestdbg(...a) { if (window.GUEST_DEBUG) console.log('[guest]', ...a); }
  console.log('[BUILD] guest.js loaded — build tag:', GUEST_BUILD_TAG);

  const GUEST_USER = '__guest__';            // in-memory key only, never stored
  const GATED = {
    assignments: 'Sign in to see your assignments.',
    progress:    'Sign in to track your progress.',
    calendar:    'Sign in to see the class calendar.',
    profile:     'Sign in to see your profile.',
  };

  let rec = null;             // the guest's temporary user record
  let streakReset = false;    // did the guest miss a problem?
  let lastLoad = 'not attempted';

  const $ = id => document.getElementById(id);
  const fsMod = () => import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');

  // ── Public content ──────────────────────────────────────────────────
  async function loadGuestData() {
    const { query, collection, where, getDocs } = window._firestoreQuery;
    const db   = window._getFirestoreDb();
    const list = snap => snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const byOrder = (a, b) => (a.order ?? 999) - (b.order ?? 999);

    // Problems and folders are the product: if either fails, so does guest mode.
    const [problems, folders, posts] = await Promise.all([
      getDocs(query(collection(db, 'problems'), where('enabled', '==', true))),
      getDocs(collection(db, 'folders')),
      getDocs(query(collection(db, 'posts'), where('status', '==', 'published')))
        .catch(e => { console.warn('[guest] posts read failed — hiding blog posts:', e.code || e.message); return { docs: [] }; }),
      window._loadCategories(),
    ]);
    window.DB.problems = list(problems).sort(byOrder);
    window.DB.folders  = list(folders).sort(byOrder);
    window.DB.posts    = list(posts);
  }

  // ── Enter guest mode ────────────────────────────────────────────────
  window.startGuest = async function startGuest() {
    if (window.S.guest || window.S.uid) { guestdbg('startGuest ignored — session already active'); return true; }
    try {
      await loadGuestData();
      lastLoad = 'ok';
    } catch (e) {
      lastLoad = e.code || e.message;
      console.warn('[guest] public read failed:', lastLoad, '— showing the sign-in screen.',
        'If this says permission-denied, publish the rules at the top of js/guest.js.');
      if (!window.S.uid) { buildUI(); showAuth(); }
      return false;
    }
    if (window.S.uid) { guestdbg('signed in while guest data loaded — skipping guest entry'); return true; }

    streakReset = false;
    rec = { username: GUEST_USER, isAdmin: false, scores: {}, streak: 0,
            assignSubmissions: {}, assignAttempts: {}, probRatings: {}, attemptLog: [] };
    window.S.guest = true;
    window.S.user = GUEST_USER;
    window.S.isAdmin = false;
    window.DB.users[GUEST_USER] = rec;

    document.body.classList.add('is-guest');
    buildUI();
    updateBar();
    $('topbar-name').textContent = '';
    $('streak-val').textContent = 0;
    $('navt-editor').classList.add('hidden');
    $('navt-admin').classList.add('hidden');
    closeAuth();
    window.buildPracticeSidebar();
    window.showView('home');
    window.track?.('guest_session');
    guestdbg('entered — problems:', window.DB.problems.length, '| folders:', window.DB.folders.length,
             '| posts:', window.DB.posts.length);
    return true;
  };

  // ── Leave guest mode: move progress onto the account ────────────────
  // Called by firebase.js once the profile is loaded, before enterApp().
  window.endGuest = function endGuest(uid, profile) {
    if (!window.S.guest) return;
    const mine = rec;
    const keys = Object.keys(mine.scores);
    rec = null;
    window.S.guest = false;
    delete window.DB.users[GUEST_USER];
    document.body.classList.remove('is-guest');
    $('auth-reason').textContent = '';
    window.MTN?.loadStructure?.(true);       // re-read with the account's access
    guestdbg('ending — uid:', uid, '| topics:', keys.length, '| solves:', mine.attemptLog.length);
    if (!keys.length) return;

    // In memory first, so the home stats are right immediately.
    keys.forEach(k => {
      const s = profile.scores[k] || (profile.scores[k] = { attempted: 0, correct: 0 });
      s.attempted += mine.scores[k].attempted;
      s.correct   += mine.scores[k].correct;
    });
    profile.streak = (streakReset ? 0 : profile.streak) + mine.streak;
    profile.attemptLog.push(...mine.attemptLog);

    saveToAccount(uid, mine, keys, profile.streak);
  };

  // One merge write, so it either all lands or none of it does.
  async function saveToAccount(uid, mine, keys, streak) {
    try {
      const { setDoc, increment, arrayUnion } = await fsMod();
      const payload = { streak, scores: {} };
      keys.forEach(k => { payload.scores[k] = {
        attempted: increment(mine.scores[k].attempted),
        correct:   increment(mine.scores[k].correct),
      }; });
      if (mine.attemptLog.length) payload.attemptLog = arrayUnion(...mine.attemptLog);
      await setDoc(window._docRef('users', uid), payload, { merge: true });
      guestdbg('progress saved to account', uid, payload);
      const n = new Set(mine.attemptLog.map(e => e.probId)).size;
      toast(n ? `Saved ${n} solved problem${n === 1 ? '' : 's'} to your account.` : 'Saved your practice to your account.');
    } catch (e) {
      console.error('[guest] saving progress to account FAILED:', e.code, e.message);
      toast("The practice you did before signing in couldn't be saved. New work will be.");
    }
  }

  // ── Keep guest activity out of Firestore ────────────────────────────
  // practice.js already updates the in-memory record; these are the writes.
  ['recordAttempt', 'recordCorrect', 'recordStreak', 'logAttempt'].forEach(name => {
    const orig = window[name];
    if (typeof orig !== 'function') { console.error('[guest] missing global, cannot wrap:', name); return; }
    window[name] = function (arg) {
      if (!window.S.guest) return orig.apply(this, arguments);
      if (name === 'recordStreak' && !arg) streakReset = true;
      if (name === 'logAttempt') { rec.attemptLog.push(arg); updateBar(); }
      guestdbg(name, 'kept in memory only');
    };
  });

  // ── Screens ─────────────────────────────────────────────────────────
  function showAuth(reason, tab) {
    $('auth-reason').textContent = reason || '';
    $('screen-app').classList.add('hidden');
    $('screen-auth').classList.remove('hidden');
    const btn = document.querySelectorAll('.auth-tab')[tab === 'register' ? 1 : 0];
    window.setAuthTab(tab === 'register' ? 'register' : 'login', btn);
    window.scrollTo(0, 0);
  }
  function closeAuth() {
    $('screen-auth').classList.add('hidden');
    $('screen-app').classList.remove('hidden');
  }
  window.openSignIn = (reason, tab) => showAuth(reason, tab);

  // app.js showView() asks first. True = handled here, don't show the view.
  window.guestGate = function guestGate(view) {
    if (!window.S.guest || !GATED[view]) return false;
    guestdbg('gated view:', view);
    showAuth(GATED[view]);
    return true;
  };

  window.guestHomeHTML = function guestHomeHTML() {
    const n = window.DB.problems.length;
    return `<div class="home-hero">
        <div class="home-hero-title">Circuits Practice</div>
        <p class="guest-intro">Work through ${n} circuit analysis problem${n === 1 ? '' : 's'}. You don't need an account.</p>
        <button type="button" class="btn btn-accent" onclick="showView('practice')">Start practicing</button>
      </div>`;
  };

  function updateBar() {
    const el = $('guest-bar-text');
    if (!el || !rec) return;
    const n = new Set(rec.attemptLog.map(e => e.probId)).size;
    el.textContent = n
      ? `${n} solved, not saved. Sign in before you close or refresh this page to keep ${n === 1 ? 'it' : 'them'}.`
      : "You're not signed in, so your progress won't be saved.";
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'guest-toast';
    t.setAttribute('role', 'status');
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 7000);
  }

  function buildUI() {
    if ($('guest-bar')) return;

    const css = document.createElement('style');
    css.textContent = `
      #guest-bar { display: none; align-items: center; gap: 12px; flex-wrap: wrap; margin-left: var(--menu-w);
        padding: 9px 1.5rem; background: var(--bg3); border-bottom: 1px solid var(--border); font-size: 13px; color: var(--text2); }
      #guest-bar-text { flex: 1 1 220px; }
      #guest-signin { display: none; }
      .is-guest #guest-bar { display: flex; }
      .is-guest #guest-signin { display: inline-flex; }
      .is-guest #topbar-av, .is-guest #navt-profile, .is-guest #topbar-admin-badge,
      .is-guest .topbar-right [onclick="doLogout()"] { display: none; }
      .guest-intro { margin: 6px 0 14px; font-size: 15px; color: var(--text2); }
      #auth-reason { font-size: 14px; color: var(--text); }
      #auth-reason:empty { display: none; }
      #auth-guest { background: none; border: 0; font: inherit; font-size: 13px; color: var(--accent2); cursor: pointer; text-decoration: underline; }
      .guest-toast { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 300; max-width: 92vw;
        padding: 10px 16px; background: var(--bg4); color: var(--text); border: 1px solid var(--border2); border-radius: var(--r2); font-size: 14px; }
      @media (max-width: 860px) { #guest-bar { margin-left: 0; padding: 9px 1rem; } }`;
    document.head.appendChild(css);

    const bar = document.createElement('div');
    bar.id = 'guest-bar';
    bar.innerHTML = `<span id="guest-bar-text" aria-live="polite"></span>
      <button type="button" class="btn btn-sm" id="guest-register">Create account</button>`;
    document.querySelector('#screen-app .topbar').after(bar);
    $('guest-register').addEventListener('click', () => showAuth('', 'register'));

    const signin = document.createElement('button');
    signin.type = 'button';
    signin.id = 'guest-signin';
    signin.className = 'btn btn-sm btn-accent';
    signin.textContent = 'Sign in';
    signin.addEventListener('click', () => showAuth());
    document.querySelector('.topbar-right').appendChild(signin);

    const card = document.querySelector('#screen-auth .auth-card');
    const reason = document.createElement('div');
    reason.id = 'auth-reason';
    card.before(reason);
    const back = document.createElement('button');
    back.type = 'button';
    back.id = 'auth-guest';
    back.textContent = 'Continue without signing in';
    back.addEventListener('click', async () => {
      if (window.S.guest) { closeAuth(); return; }
      back.disabled = true;
      const ok = await window.startGuest();
      back.disabled = false;
      if (!ok) $('auth-reason').textContent = "Practice without an account isn't available right now. Please sign in.";
    });
    card.after(back);
  }
  buildUI();

  window.GUEST = {
    tag: GUEST_BUILD_TAG,
    diag() {
      const out = { build: GUEST_BUILD_TAG, guest: !!window.S.guest, uid: window.S.uid, lastLoad,
        problems: window.DB.problems.length, folders: window.DB.folders.length, posts: window.DB.posts.length,
        scores: rec?.scores, solves: rec?.attemptLog.map(e => e.probTitle), streakReset };
      console.log('[guest] diag', out);
      return out;
    },
  };
})();
