console.log('[BUILD] firebase.js loaded — build tag: fb-2027-01-01-login');

/* firebase.js — Firebase initialisation + DB layer
   All other JS files call saveDB() / loadDB() / window.S / window.DB
   exactly as before — this file is the only thing that changes. */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  sendEmailVerification,
  reload,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  collectionGroup,
  getDocs,
  deleteDoc,
  arrayUnion,
  addDoc,
  increment,
  query,
  where,
  orderBy,
  limit,
  startAfter
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  getAnalytics,
  logEvent,
  setUserId,
  setUserProperties
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-analytics.js";

// ── Config ────────────────────────────────────
const firebaseConfig = {
  apiKey:            "AIzaSyDjZjWJm4XVDMHo0rnEdxZzKwDSS0ie2KQ",
  authDomain:        "circuitspractice-b4cb0.firebaseapp.com",
  projectId:         "circuitspractice-b4cb0",
  storageBucket:     "circuitspractice-b4cb0.firebasestorage.app",
  messagingSenderId: "14921793805",
  appId:             "1:14921793805:web:146e3685cb1af09e847044",
  measurementId:     "G-BVTRKSKQBJ"
};

// ── Email verification kill switch ────────────
// UConn's Microsoft Defender ATP tenant policy swallows verification mail, so
// @uconn.edu registrants can never complete the flow. Set to false to let
// self-registered accounts into the app immediately after registration.
//
// This MUST stay in sync with verified() in firestore.rules:
//   VERIFY_REQUIRED = false  ⟷  verified() { return request.auth != null; }
//   VERIFY_REQUIRED = true   ⟷  verified() with the email_verified check restored
// Flipping only one side either locks self-registered users out of all content
// (rules strict, client lax) or lets them into a UI they can't read data for.
//
// The #screen-verify UI and its handlers (resendVerificationEmail,
// checkVerificationAndContinue, verifySignOutAndReturn) are left in place and
// still work — they're simply never reached while this is false.
const VERIFY_BUILD_TAG  = 'fb-2027-01-01-login';
const VERIFY_REQUIRED   = false;

// Debug helper — set window.VERIFY_DEBUG = false in console to silence.
if (window.VERIFY_DEBUG === undefined) window.VERIFY_DEBUG = true;
function vdbg(...a) {
  if (window.VERIFY_DEBUG) console.log('%c[verify]', 'color:#c87137;font-weight:600', ...a);
}
vdbg('module init — VERIFY_REQUIRED:', VERIFY_REQUIRED, '| build:', VERIFY_BUILD_TAG);
if (!VERIFY_REQUIRED) {
  vdbg('email verification is DISABLED — firestore.rules verified() must also be relaxed, ' +
       'or self-registered users will sign in successfully but read nothing');
}
window.CP_VERIFY_REQUIRED = VERIFY_REQUIRED; // read-only mirror for console inspection

const app       = initializeApp(firebaseConfig);
const auth      = getAuth(app);
const db        = getFirestore(app);

// Expose the Firebase app instance so assignments.js can call getFunctions()
// without re-initializing (avoids "Firebase: App named '[DEFAULT]' already exists" error).
window._firebaseApp = app;
// Expose db + Firestore query helpers for adminlog.js
window._getFirestoreDb = () => db;
window._firestoreQuery = { query, collection, collectionGroup, where, doc, deleteDoc, updateDoc, orderBy, limit, startAfter, getDocs };

// Analytics may fail in dev (localhost/file://) or if blocked by an ad blocker.
// Wrap in try/catch so a failure here never prevents login from working.
let analytics = null;
try { analytics = getAnalytics(app); } catch(e) { console.info('Analytics unavailable:', e.message); }

// ── User data sanitization ────────────────────
// Called on every user object read from Firestore.
// Enforces strict types on every field so a malicious value
// (e.g. streak = "<img onerror=...>") can never reach the DOM.
// Any field that isn't the expected type is reset to its safe default.
window.sanitizeUser = function(data) {
  const safe = {};

  // Preserve the document ID
  safe.uid = typeof data.uid === 'string' ? data.uid : '';

  // String fields — must be plain strings with no HTML; strip tags entirely
  const stripTags = v => typeof v === 'string' ? v.replace(/<[^>]*>/g, '').slice(0, 200) : '';
  safe.username        = stripTags(data.username);
  safe.notifPrefs      = {};
  if (data.notifPrefs && typeof data.notifPrefs === 'object') {
    safe.notifPrefs.email         = stripTags(data.notifPrefs.email).slice(0, 200);
    safe.notifPrefs.posts         = !!data.notifPrefs.posts;
    safe.notifPrefs.announcements = !!data.notifPrefs.announcements;
    safe.notifPrefs.assignments   = !!data.notifPrefs.assignments;
  }

  // Boolean fields — must be exactly true or false
  safe.isAdmin = data.isAdmin === true;
  safe.selfRegistered = data.selfRegistered === true;

  // Numeric fields — must be a finite non-negative integer
  const safeInt = (v, max = 1e6) => {
    const n = parseInt(v, 10);
    return (Number.isFinite(n) && n >= 0 && n <= max) ? n : 0;
  };
  safe.streak = safeInt(data.streak, 9999);

  // scores — object of { topicKey: { correct: int, attempted: int } }
  safe.scores = {};
  if (data.scores && typeof data.scores === 'object') {
    for (const [k, v] of Object.entries(data.scores)) {
      if (typeof k !== 'string' || k.length > 100) continue;
      if (!v || typeof v !== 'object') continue;
      safe.scores[k.replace(/<[^>]*>/g, '')] = {
        correct:   safeInt(v.correct),
        attempted: safeInt(v.attempted),
      };
    }
  }

  // assignSubmissions — object of { assignId: { probId: submission } }
  safe.assignSubmissions = {};
  if (data.assignSubmissions && typeof data.assignSubmissions === 'object') {
    for (const [aId, probs] of Object.entries(data.assignSubmissions)) {
      if (typeof aId !== 'string' || aId.length > 100) continue;
      if (!probs || typeof probs !== 'object') continue;
      safe.assignSubmissions[aId] = {};
      for (const [pId, sub] of Object.entries(probs)) {
        if (typeof pId !== 'string' || pId.length > 100) continue;
        if (!sub || typeof sub !== 'object') continue;
        safe.assignSubmissions[aId][pId] = {
          correct:   !!sub.correct,
          late:      !!sub.late,
          timestamp: safeInt(sub.timestamp, Date.now() + 1e10),
          details:   Array.isArray(sub.details) ? sub.details.map(d => ({
            label:     stripTags(String(d.label || '')),
            submitted: parseFloat(d.submitted) || 0,
            expected:  parseFloat(d.expected)  || 0,
            unit:      stripTags(String(d.unit || '')).slice(0, 10),
            ok:        !!d.ok,
          })) : [],
        };
      }
    }
  }

  // assignAttempts — tracks how many times each student has attempted a problem
  // in an assignment. Keyed by "assignId-probId-username". Used to enforce
  // per-problem attempt limits and must survive page refreshes.
  safe.assignAttempts = {};
  if (data.assignAttempts && typeof data.assignAttempts === 'object') {
    for (const [k, v] of Object.entries(data.assignAttempts)) {
      if (typeof k !== 'string' || k.length > 200) continue;
      const cleanKey = k.replace(/<[^>]*>/g, '').trim();
      if (!cleanKey) continue;                               // skip empty / pure-tag keys
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n >= 0 && n <= 9999) {
        safe.assignAttempts[cleanKey] = n;
      }
    }
  }

  // attemptLog — array, keep structure but sanitize string fields
  safe.attemptLog = [];
  if (Array.isArray(data.attemptLog)) {
    safe.attemptLog = data.attemptLog.slice(-500).map(e => ({
      ts:          safeInt(e.ts, Date.now() + 1e10),
      assignId:    stripTags(String(e.assignId  || '')).slice(0, 100),
      probId:      stripTags(String(e.probId    || '')).slice(0, 100),
      probTitle:   stripTags(String(e.probTitle || '')).slice(0, 200),
      assignTitle: stripTags(String(e.assignTitle||'')).slice(0, 200),
      attemptNum:  safeInt(e.attemptNum, 100),
      correct:     !!e.correct,
      late:        !!e.late,
      answers: Array.isArray(e.answers) ? e.answers.map(a => ({
        label:     stripTags(String(a.label    || '')).slice(0, 100),
        submitted: parseFloat(a.submitted)     || 0,
        expected:  parseFloat(a.expected)      || 0,
        unit:      stripTags(String(a.unit     || '')).slice(0, 10),
        ok:        !!a.ok,
      })) : [],
    }));
  }

  // probRatings — { probId: 1-5 } — written by ratings.js via saveUserOnly
  safe.probRatings = {};
  if (data.probRatings && typeof data.probRatings === 'object') {
    for (const [k, v] of Object.entries(data.probRatings)) {
      if (typeof k !== 'string' || k.length > 100) continue;
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 5) {
        safe.probRatings[k] = n;
      }
    }
  }

  // manualGrades — { colId: { score, comment, posted } }
  // Written by admins only, through saveManualGradeForUser. Students read their
  // own to see lab and attendance grades. Without this block the grades are
  // dropped on load and the gradebook looks empty.
  safe.manualGrades = {};
  if (data.manualGrades && typeof data.manualGrades === 'object') {
    for (const [k, v] of Object.entries(data.manualGrades)) {
      if (typeof k !== 'string' || k.length > 100) continue;
      if (!v || typeof v !== 'object') continue;
      const score = parseFloat(v.score);
      safe.manualGrades[k] = {
        score:   Number.isFinite(score) ? score : null,
        comment: typeof v.comment === 'string' ? v.comment.replace(/<[^>]*>/g, '').slice(0, 500) : '',
        posted:  v.posted === true,
      };
    }
  }

  return safe;
};


// ALWAYS use this when inserting any user-supplied value into innerHTML.
// Converts < > & " ' into HTML entities so the browser treats them as text,
// never as executable markup.
window.escHtml = function(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};


// ── Blog categories — single source of truth ──
// Both the blog page AND the home page render category pills from here,
// so a colour set in the Category editor is consistent everywhere.
// Stored in Firestore at config/blogCategories as { list:[{name,color}] }.
window.DEFAULT_CATEGORIES = [
  { name:'Tutorial',     color:'#4fa3e0' },
  { name:'Update',       color:'#9d7de8' },
  { name:'Announcement', color:'#e07c4f' },
  { name:'Resource',     color:'#4fba7c' },
];

window.hexToRgb = function(hex) {
  const r = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return r ? `${parseInt(r[1],16)},${parseInt(r[2],16)},${parseInt(r[3],16)}` : '157,125,232';
};

window.categoryPill = function(cat, categories) {
  const list = categories || window.DB.categories || window.DEFAULT_CATEGORIES;
  const match = list.find(c => c.name === cat);
  const color = match?.color || null;
  const style = color
    ? `background:rgba(${window.hexToRgb(color)},.12);color:${color};border:0.5px solid rgba(${window.hexToRgb(color)},.30)`
    : 'background:rgba(157,125,232,.08);color:var(--text3);border:0.5px solid var(--border)';
  return `<span class="pill" style="${style}">${window.escHtml(cat)}</span>`;
};

// Alias for backwards compatibility with any references to the old name
window.catPill = window.categoryPill;

// Persist the category list (admin only). Firestore rules also enforce admin.
window.saveCategories = async function() {
  if (!window.S.isAdmin) { console.warn('[security] saveCategories blocked'); return; }
  const list = Array.isArray(window.DB.categories) ? window.DB.categories : [];
  try {
    await setDoc(doc(db, 'config', 'blogCategories'), { list }, { merge: false });
  } catch(e) {
    console.error('saveCategories failed:', e.code, e.message);
    throw e;
  }
};


function track(eventName, params = {}) {
  if (!analytics) return;
  try { logEvent(analytics, eventName, params); } catch(e) {}
}
// Expose globally so other modules (practice.js, assignments.js) can call it
window.track = track;

// ── In-memory DB mirror ───────────────────────
window.DB = { users:{}, problems:[], folders:[], assignments:[], posts:[], topics:[], homepage:{}, events:[], sections:[], categories:[] };
window.S  = {
  user:null, isAdmin:false, uid:null,
  activeFolderId:null, activeBuiltin:null, currentBuiltinProb:null,
  folderProblems:[], folderIdx:0,
  editingId:null, editorVars:[], editorImg:null, formEnabled:true,
  editingAssignId:null, editingPostId:null, blogFilter:'All', blogSearch:'', blogAuthor:'All'
};

let _varCtr = 0;
window.nextVarId = () => _varCtr++;

// ── Helpers ───────────────────────────────────
function toArray(snapshot) {
  return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
}

// ── Load shared content from Firestore ────────
// FIX: Each collection is fetched individually so a permission error on one
// (e.g. draft posts blocked by rules, or sections if not yet admin) cannot
// crash the entire Promise.all and silently abort the login flow.
async function safeGetDocs(col) {
  try {
    return await getDocs(collection(db, col));
  } catch(e) {
    console.warn(`[loadSharedData] ${col} read failed (${e.code || e.message}) — using empty fallback`);
    return { docs: [] };
  }
}

async function safeGetDoc(ref) {
  try {
    return await getDoc(ref);
  } catch(e) {
    console.warn(`[loadSharedData] doc read failed (${e.code || e.message}) — using empty fallback`);
    return { exists: () => false };
  }
}

async function loadSharedData() {
  console.log('[loadSharedData] starting — isAdmin:', window.S.isAdmin);

  const [probSnap, postSnap, assignSnap, folderSnap, topicSnap, hpSnap, evSnap, ratingSnap, sectSnap] = await Promise.all([
    safeGetDocs('problems'),
    safeGetDocs('posts'),
    safeGetDocs('assignments'),
    safeGetDocs('folders'),
    safeGetDocs('topics'),
    safeGetDoc(doc(db, 'config', 'homepage')),
    safeGetDocs('events'),
    safeGetDocs('ratings'),
    window.S.isAdmin ? safeGetDocs('sections') : Promise.resolve({ docs: [] }),
  ]);

  window.DB.problems    = toArray(probSnap).sort((a,b) => (a.order ?? 999) - (b.order ?? 999));
  window.DB.posts       = toArray(postSnap);
  window.DB.assignments = toArray(assignSnap);
  window.DB.folders     = toArray(folderSnap).sort((a,b) => (a.order ?? 999) - (b.order ?? 999));
  window.DB.topics      = toArray(topicSnap);
  window.DB.homepage    = hpSnap.exists() ? hpSnap.data() : { banner:'', bannerEnabled:true };
  window.DB.events      = toArray(evSnap);
  window.DB.sections    = toArray(sectSnap);

  console.log('[loadSharedData] loaded — problems:', window.DB.problems.length,
              '| assignments:', window.DB.assignments.length,
              '| posts:', window.DB.posts.length,
              '| sections:', window.DB.sections.length);

  await Promise.all([loadCategories(), loadManualGradeCols()]);

  // Merge rating aggregates onto problem objects
  const ratingsMap = {};
  toArray(ratingSnap).forEach(r => { ratingsMap[r.id] = r; });
  window.DB.problems.forEach(p => {
    const r = ratingsMap[p.id];
    if (r) { p.ratingAvg = r.avg; p.ratingCount = r.count; }
  });
  window.DB.problems.forEach(p => { if (p.enabled === undefined) p.enabled = true; });
}

// Shared with guest.js, which loads public content without signing in.
async function loadCategories() {
  // Blog categories — read separately and defensively. If this doc is missing
  // OR the Firestore rules deny reading it, we fall back to defaults instead of
  // letting the whole app fail to load.
  window.DB.categories = window.DEFAULT_CATEGORIES.map(c => ({ ...c }));
  try {
    const catSnap = await getDoc(doc(db, 'config', 'blogCategories'));
    const _catList = (catSnap.exists() && Array.isArray(catSnap.data().list)) ? catSnap.data().list : null;
    if (_catList && _catList.length) {
      window.DB.categories = _catList
        .filter(c => c && typeof c.name === 'string')
        .map(c => ({
          name:  c.name.replace(/<[^>]*>/g, '').slice(0, 40),
          color: (typeof c.color === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(c.color.trim())) ? c.color.trim() : '#9d7de8',
        }));
    }
  } catch(e) {
    console.warn('blogCategories read failed — using default categories:', e.code || e.message);
  }
}
window._loadCategories = loadCategories;

// ── Manual grade columns (labs, attendance, exams…) ──
// Definitions live in config/manualGradeCols as { cols:[{id,name,maxScore,type,posted}] }.
// Each student's scores live on their own user doc, under manualGrades.
if (window.GRADES_DEBUG === undefined) window.GRADES_DEBUG = true;
function gradesdbg(...a) { if (window.GRADES_DEBUG) console.log('[grades]', ...a); }
let _gradeColsLoaded = false;

async function loadManualGradeCols() {
  window.DB.manualGradeCols = [];
  _gradeColsLoaded = false;
  try {
    const snap = await getDoc(doc(db, 'config', 'manualGradeCols'));
    if (snap.exists() && Array.isArray(snap.data().cols)) {
      window.DB.manualGradeCols = snap.data().cols
        .filter(c => c && typeof c.id === 'string' && typeof c.name === 'string')
        .map(c => ({
          id:       c.id.replace(/<[^>]*>/g, '').slice(0, 100),
          name:     c.name.replace(/<[^>]*>/g, '').slice(0, 80),
          maxScore: (typeof c.maxScore === 'number' && c.maxScore > 0) ? c.maxScore : 100,
          type:     typeof c.type === 'string' ? c.type.replace(/<[^>]*>/g, '').slice(0, 40) : 'Other',
          posted:   c.posted === true,
        }));
    }
    _gradeColsLoaded = true;
    gradesdbg('columns loaded:', window.DB.manualGradeCols.length);
  } catch(e) {
    console.warn('[grades] column read failed — showing none:', e.code || e.message);
  }
}

// Replaces the whole column list, so it refuses to run if the list never
// loaded: saving then would wipe every existing column.
window.saveManualGradeCols = async function() {
  if (!window.S.isAdmin) { console.warn('[security] saveManualGradeCols blocked'); return; }
  if (!_gradeColsLoaded) throw new Error("Your existing columns didn't load. Refresh the page before saving.");
  const cols = (window.DB.manualGradeCols || []).map(c => ({
    id:       String(c.id || '').slice(0, 100),
    name:     String(c.name || '').slice(0, 80),
    maxScore: parseFloat(c.maxScore) > 0 ? parseFloat(c.maxScore) : 100,
    type:     String(c.type || 'Other').slice(0, 40),
    posted:   c.posted === true,
  }));
  await setDoc(doc(db, 'config', 'manualGradeCols'), { cols }, { merge: false });
  gradesdbg('columns saved:', cols.length);
};

// Writes one student's grade in one column, leaving their other columns alone.
// entry = { score: number|null, comment: string, posted: bool }
window.saveManualGradeForUser = async function(targetUid, colId, entry) {
  if (!window.S.isAdmin) { console.warn('[security] saveManualGradeForUser blocked'); return; }
  const score = parseFloat(entry.score);
  await updateDoc(doc(db, 'users', targetUid), {
    [`manualGrades.${colId}`]: {
      score:   Number.isFinite(score) ? score : null,
      comment: typeof entry.comment === 'string' ? entry.comment.slice(0, 500) : '',
      posted:  entry.posted === true,
    },
  });
  gradesdbg('grade saved — uid:', targetUid, '| column:', colId, '| posted:', entry.posted === true);
};

// ── Load this user's profile ──────────────────
async function loadUserProfile(uid) {
  console.log('[loadUserProfile] fetching uid:', uid);
  let snap;
  try {
    snap = await getDoc(doc(db, 'users', uid));
  } catch(e) {
    console.error('[loadUserProfile] Firestore read FAILED:', e.code, e.message,
                  '— check Firestore rules for users collection');
    return null;
  }
  if (!snap.exists()) {
    console.warn('[loadUserProfile] no document found for uid:', uid,
                 '— profile may not have been created yet');
    return null;
  }
  const raw  = snap.data();
  console.log('[loadUserProfile] raw from Firestore — username:', raw.username,
              '| isAdmin:', raw.isAdmin,
              '| assignAttempts keys:', Object.keys(raw.assignAttempts || {}).length,
              '| assignSubmissions keys:', Object.keys(raw.assignSubmissions || {}).length);
  const data = sanitizeUser(raw);
  console.log('[loadUserProfile] after sanitizeUser — isAdmin:', data.isAdmin,
              '| assignAttempts keys:', Object.keys(data.assignAttempts || {}).length);
  window.DB.users[data.username] = data;
  return data;
}

// ── saveDB — writes everything back ──────────
// Called exactly the same way as the localStorage version.
// Writes current user profile + any changed shared collections.
window.saveDB = async function() {
  const uid = window.S.uid;
  if (!uid) return;

  // Always save current user's own profile (allowed for all users). Goes through
  // the saveUserOnly whitelist: writing the whole in-memory copy would include
  // server-owned fields, which firestore.rules refuses.
  await window.saveUserOnly();

  // Shared data writes are admin-only — Firestore rules enforce this too,
  // but we guard here to avoid noisy permission-denied errors in the console.
  if (!window.S.isAdmin) return;

  const writes = [];

  // Stamp order index before building write calls
  window.DB.problems.forEach((p, i) => { p.order = i; });
  window.DB.folders.forEach((f, i)  => { f.order = i; });

  for (const p of window.DB.problems) {
    const { id, ...data } = p;
    writes.push(setDoc(doc(db, 'problems', id), data, { merge: true }));
  }
  for (const p of window.DB.posts) {
    const { id, ...data } = p;
    writes.push(setDoc(doc(db, 'posts', id), data, { merge: true }));
  }
  for (const a of window.DB.assignments) {
    const { id, ...data } = a;
    writes.push(setDoc(doc(db, 'assignments', id), data, { merge: true }));
  }
  for (const f of window.DB.folders) {
    const { id, ...data } = f;
    writes.push(setDoc(doc(db, 'folders', id), data, { merge: true }));
  }
  for (const t of window.DB.topics) {
    const { id, ...data } = t;
    writes.push(setDoc(doc(db, 'topics', id), data, { merge: true }));
  }
  if (window.DB.homepage) {
    writes.push(setDoc(doc(db, 'config', 'homepage'), window.DB.homepage, { merge: true }));
  }

  await Promise.all(writes);
};

// Lightweight version — only saves current user profile (for score/streak updates)
window.saveUserOnly = async function() {
  const uid = window.S.uid;
  if (!uid) { console.warn('saveUserOnly: no uid'); return; }
  const u = window.DB.users[window.S.user];
  if (!u) { console.warn('saveUserOnly: no user object'); return; }

  // Whitelist exact fields and enforce types before writing.
  // This list must match the users update rule in firestore.rules. One field
  // that isn't allowed there makes the whole write fail.
  //
  // IMPORTANT — assignSubmissions and assignAttempts are deliberately EXCLUDED.
  // They are grades: only the submitAssignment Cloud Function writes them. The
  // in-memory copies are for display.
  //
  // attemptLog is also excluded — it is written exclusively via logAttempt →
  // arrayUnion, which appends atomically.
  const safe = {
    scores:            (u.scores && typeof u.scores === 'object') ? u.scores : {},
    streak:            (Number.isFinite(parseInt(u.streak)) && parseInt(u.streak) >= 0)
                         ? parseInt(u.streak) : 0,
    notifPrefs:        (u.notifPrefs && typeof u.notifPrefs === 'object')
                         ? {
                             email:         typeof u.notifPrefs.email === 'string'
                                              ? u.notifPrefs.email.slice(0, 200) : '',
                             posts:         !!u.notifPrefs.posts,
                             announcements: !!u.notifPrefs.announcements,
                             assignments:   !!u.notifPrefs.assignments,
                           }
                         : {},
    // probRatings — student difficulty ratings, written by ratings.js
    probRatings:       (u.probRatings && typeof u.probRatings === 'object')
                         ? u.probRatings : {},
  };

  try {
    await setDoc(doc(db, 'users', uid), safe, { merge: true });
  } catch(e) {
    console.error('saveUserOnly failed:', e.code, e.message);
    throw e;
  }
};

// Append a single attempt record to the user's attemptLog array in Firestore.
// Batches entries in memory and flushes every 60 seconds to reduce writes.
// This turns 10 individual writes into 1, crucial for large exams.
const _attemptQueue = [];
let   _attemptFlushTimer = null;

window.logAttempt = function(entry) {
  _attemptQueue.push(entry);
  // Mirror into the in-memory user so in-session reads (and the next saveUserOnly
  // call, if attemptLog were included) see the latest data. We keep this separate
  // from the Firestore write (arrayUnion) so there's no overwrite conflict.
  const _lUser = window.DB?.users?.[window.S?.user];
  if (_lUser) { if (!Array.isArray(_lUser.attemptLog)) _lUser.attemptLog = []; _lUser.attemptLog.push(entry); }
  if (!_attemptFlushTimer) {
    _attemptFlushTimer = setTimeout(_flushAttemptLog, 60000); // 60 second batch window
  }
};

async function _flushAttemptLog() {
  _attemptFlushTimer = null;
  if (!_attemptQueue.length) return;
  const uid = window.S.uid;
  if (!uid) return;
  const batch = _attemptQueue.splice(0); // drain the queue
  try {
    await updateDoc(doc(db, 'users', uid), {
      attemptLog: arrayUnion(...batch) // write all queued entries in one Firestore call
    });
  } catch(e) {
    console.warn('_flushAttemptLog failed:', e);
    // Put them back so they don't get lost
    _attemptQueue.unshift(...batch);
  }
}

// Flush on page unload so nothing is lost when student closes tab
window.addEventListener('beforeunload', () => {
  if (_attemptQueue.length && window.S.uid) {
    _flushAttemptLog();
  }
});

// beforeunload often fires too late for the write to leave the browser. Hiding
// the tab (switching, closing, locking a phone) is the last reliable moment.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && window.S.uid) _flushAttemptLog();
});

// Save just the homepage config
window.saveHomepage = async function() {
  if (window.DB.homepage) {
    await setDoc(doc(db, 'config', 'homepage'), window.DB.homepage, { merge: true });
  }
};

// Append a record to the top-level `auditLog` collection in Firestore.
window.logAdminAction = async function(action, details = {}) {
  try {
    await addDoc(collection(db, 'adminLog'), {
      ts:       Date.now(),
      admin:    window.S.user || '—',
      action,
      ...details,
    });
  } catch(e) {
    console.warn('logAdminAction failed:', e);
  }
};

// Write a document to the `mail` collection so the Firebase "Trigger Email"
// extension picks it up and sends it via your SMTP credentials.
// Plain scripts (notifications.js) call this since they can't import addDoc.
//
// Generates a per-recipient unsubscribe token (base64url of their email),
// adds List-Unsubscribe headers for Microsoft Defender / Gmail scoring,
// and includes both plain-text and HTML parts for best deliverability.
//
// Accepts either plain text or a pre-built HTML document as bodyText.
// Pre-built HTML (starts with <!DOCTYPE or <html) is passed through with
// an unsubscribe footer injected before </body>. Plain text is wrapped in
// the branded template.
window._addMailDoc = async function(to, subject, bodyText) {
  const token      = btoa(to).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const unsubUrl   = `https://circuitspractice.org/?unsubscribe=${token}`;
  const cfUnsubUrl = `https://us-central1-circuitspractice-b4cb0.cloudfunctions.net/unsubscribe?token=${token}`;
  const profileUrl = 'https://circuitspractice.org/?tab=profile';
  // Sending mailbox — must match the authenticated SMTP user and the
  // extension's default FROM address, or Zoho rejects the send.
  const SENDER     = 'admin@circuitspractice.org';
  const footerHtml = `<div style="font-size:11px;color:#888;text-align:center;padding:16px;border-top:1px solid #333;margin-top:16px">
    <a href="${profileUrl}" style="color:#9d7de8;text-decoration:none">Manage notifications</a> &nbsp;&middot;&nbsp;
    <a href="${unsubUrl}" style="color:#9d7de8;text-decoration:none">Unsubscribe</a>
  </div>`;

  const isPrebuiltHtml = /^[\s\S]{0,10}<!DOCTYPE/i.test(bodyText) || /^[\s\S]{0,10}<html/i.test(bodyText);

  let html, text;

  if (isPrebuiltHtml) {
    html = bodyText.includes('</body>')
      ? bodyText.replace('</body>', footerHtml + '</body>')
      : bodyText + footerHtml;
    text = bodyText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
         + '\n\n---\nManage notifications: ' + profileUrl + '\nUnsubscribe: ' + unsubUrl;
  } else {
    text = bodyText + '\n\n---\nCircuits Practice \u00b7 circuitspractice.org\nManage notifications: ' + profileUrl + '\nUnsubscribe from all emails: ' + unsubUrl;
    const safeBody = bodyText
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
    html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#0f0f1a;font-family:sans-serif">
<div style="max-width:580px;margin:32px auto;background:#1a1a2e;border:1px solid #2a2a4a;border-radius:8px;overflow:hidden">
  <div style="padding:20px 28px;border-bottom:1px solid #2a2a4a;background:#12122a">
    <span style="font-size:13px;font-weight:700;letter-spacing:.1em;color:#9d7de8">CIRCUITS PRACTICE</span>
  </div>
  <div style="padding:24px 28px;font-size:14px;line-height:1.8;color:#c8c8d8">${safeBody}</div>
  <div style="padding:16px 28px;border-top:1px solid #2a2a4a;font-size:11px;color:#555577;line-height:1.7">
    You're receiving this because you subscribed to notifications on
    <a href="https://circuitspractice.org" style="color:#9d7de8;text-decoration:none">circuitspractice.org</a>.<br>
    <a href="${profileUrl}" style="color:#9d7de8;text-decoration:none">Manage notification preferences</a> &middot;
    <a href="${unsubUrl}" style="color:#9d7de8;text-decoration:none">Unsubscribe from all emails</a>
  </div>
</div>
</body></html>`;
  }

  try {
    await addDoc(collection(db, 'mail'), {
      to,
      message: {
        subject,
        text,
        html,
        headers: {
          'List-Unsubscribe':      `<${cfUnsubUrl}>, <mailto:${SENDER}?subject=unsubscribe>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      },
    });
    return { ok: true };
  } catch(e) {
    console.error('[mail] _addMailDoc failed:', e);
    return { ok: false, error: e.message };
  }
};

// Record a practice attempt using atomic server-side increment.
window.recordScore = async function(topicKey, correct) {
  const uid = window.S.uid;
  if (!uid) return;
  const field = `scores.${topicKey}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      [`${field}.attempted`]: increment(1),
      [`${field}.correct`]:   increment(correct ? 1 : 0),
      streak: increment(correct ? 1 : -999999),
    });
  } catch(e) {
    await setDoc(doc(db, 'users', uid), {
      scores: { [topicKey]: { attempted: 1, correct: correct ? 1 : 0 } },
    }, { merge: true });
  }
};

// Record streak atomically
window.recordStreak = async function(correct) {
  const uid = window.S.uid;
  if (!uid) return;
  try {
    if (correct) {
      await updateDoc(doc(db, 'users', uid), { streak: increment(1) });
    } else {
      await updateDoc(doc(db, 'users', uid), { streak: 0 });
    }
  } catch(e) { console.warn('recordStreak failed:', e); }
};

/* ── Practice score persistence ────────────────────────────────────────────
   recordAttempt / recordCorrect were CALLED by practice.js but never defined
   anywhere in the codebase, so every practice solve threw
   "TypeError: window.recordAttempt is not a function" and aborted the rest of
   checkAnswer — killing the streak update, the ✓ banner and the mountain's
   solve hook. Defined here alongside recordStreak, which they mirror.

   Writes a single leaf via dot-notation so concurrent updates to other topics
   (or to attemptLog) can't clobber each other. Topic keys are author-supplied,
   so keys containing '.' or backticks fall back to a deep-merge setDoc.
   BUILD TAG: fb-2026-07-28-recordfns
*/
const SAFE_SCORE_KEY = /^[A-Za-z0-9 _\-()/+]+$/;

async function _bumpScore(topicKey, field) {
  const uid = window.S?.uid;
  if (!uid) { console.warn(`[score] ${field}++ skipped — no uid`); return; }
  const key = String(topicKey || 'custom');
  try {
    if (SAFE_SCORE_KEY.test(key)) {
      await updateDoc(doc(db, 'users', uid), { [`scores.${key}.${field}`]: increment(1) });
    } else {
      // Unusual key — dot-path would be misparsed. Deep-merge instead.
      await setDoc(doc(db, 'users', uid),
        { scores: { [key]: { [field]: increment(1) } } }, { merge: true });
    }
    console.log(`[score] ${key}.${field} +1`);
  } catch (e) {
    console.error(`[score] ${key}.${field} write FAILED:`, e);
  }
}

// Called on a student's FIRST submission for a problem (right or wrong).
window.recordAttempt = function(topicKey) { return _bumpScore(topicKey, 'attempted'); };

// Called the first time a problem is answered correctly.
window.recordCorrect = function(topicKey) { return _bumpScore(topicKey, 'correct'); };


window._fetchAllUsers = async function() {
  if (!window.S.isAdmin) {
    console.warn('[security] _fetchAllUsers blocked — caller is not admin');
    return [];
  }
  const snap = await getDocs(collection(db, 'users'));
  return snap.docs.map(d => sanitizeUser({ uid: d.id, ...d.data() }));
};

// Generic setDoc helper used by calendar.js
window._setDoc = async function(collectionName, id, data) {
  await setDoc(doc(db, collectionName, id), data, { merge: true });
};

// Low-level Firestore helpers used by ratings.js
window._docRef    = (col, id)       => doc(db, col, id);
window._getDoc    = (ref)           => getDoc(ref);
window._updateDoc = (ref, data)     => updateDoc(ref, data);

// Delete a Firestore document
window.deleteFromDB = async function(collectionName, id) {
  await deleteDoc(doc(db, collectionName, id));
};

// ── Auth ─────────────────────────────────────
function showAuthErr(id, msg) {
  const e = document.getElementById(id);
  e.querySelector('span').textContent = msg;
  e.classList.remove('hidden');
}
function hideAuthErr(id) { document.getElementById(id).classList.add('hidden'); }

window.setAuthTab = function(t, el) {
  document.querySelectorAll('.auth-tab').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('auth-login').classList.toggle('hidden', t !== 'login');
  document.getElementById('auth-register').classList.toggle('hidden', t !== 'register');
};

const BAD_LOGIN = ['auth/user-not-found', 'auth/invalid-credential', 'auth/wrong-password', 'auth/invalid-email'];
let _loginBusy = false;

// Accounts made with a real email can't be found from a username in the browser.
// The server checks the password, then tells us which email to sign in with.
async function _emailForUsername(username, password) {
  acctdbg('no old-style login for that username — asking the server');
  const { getFunctions, httpsCallable } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js'
  );
  const res = await httpsCallable(getFunctions(app, 'us-central1'), 'loginWithUsername')({ username, password });
  return res.data.email;
}

window.doLogin = async function() {
  if (_loginBusy) return;
  hideAuthErr('l-err');
  const idRaw = document.getElementById('l-user').value.trim();
  const pass  = document.getElementById('l-pass').value;
  if (!idRaw || !pass) { showAuthErr('l-err', 'Enter your username or email, and your password.'); return; }

  let loginEmail;

  if (!idRaw.includes('@')) {
    const safePart = idRaw.replace(/\s+/g, '.').replace(/[^a-zA-Z0-9._%+\-]/g, '');
    loginEmail = safePart + '@circuitspractice.app';
  } else {
    const typedEmail = idRaw.toLowerCase();
    const cached = localStorage.getItem('cp_legacy_' + typedEmail);
    if (cached) {
      loginEmail = cached;
    } else {
      loginEmail = typedEmail;
    }
  }

  const isEmail = idRaw.includes('@');
  const btn = document.querySelector('#auth-login .btn-accent');
  _loginBusy = true;
  if (btn) btn.disabled = true;
  try {
    try {
      await signInWithEmailAndPassword(auth, loginEmail, pass);
    } catch(e) {
      if (isEmail || !BAD_LOGIN.includes(e.code)) throw e;
      await signInWithEmailAndPassword(auth, await _emailForUsername(idRaw, pass), pass);
    }
    // onAuthStateChanged handles the rest
  } catch(e) {
    console.warn('[doLogin] FAILED:', e.code);
    if (e.code === 'functions/resource-exhausted') {
      showAuthErr('l-err', e.message);
    } else if (!isEmail && (BAD_LOGIN.includes(e.code) || String(e.code).startsWith('functions/'))) {
      showAuthErr('l-err', 'Username or password incorrect. Check the capitals, or sign in with your email.');
    } else if (BAD_LOGIN.includes(e.code)) {
      localStorage.removeItem('cp_legacy_' + idRaw.toLowerCase());
      showAuthErr('l-err', 'Email or password incorrect.');
    } else {
      showAuthErr('l-err', e.message);
    }
  } finally {
    _loginBusy = false;
    if (btn) btn.disabled = false;
  }
};

// ── Self-serve password reset ─────────────────
window.toggleResetForm = function() {
  const box = document.getElementById('auth-reset');
  if (!box) return;
  const showing = !box.classList.contains('hidden');
  box.classList.toggle('hidden', showing);
  if (!showing) {
    const pre = document.getElementById('l-user').value.trim();
    const inp = document.getElementById('l-reset-email');
    if (inp && pre.includes('@')) inp.value = pre;
    inp?.focus();
  }
};

window.sendPasswordReset = async function() {
  const email = document.getElementById('l-reset-email')?.value.trim() || '';
  const ok  = document.getElementById('l-reset-ok');
  const err = document.getElementById('l-reset-err');
  ok?.classList.add('hidden'); err?.classList.add('hidden');
  const showErr = m => { if (err) { err.querySelector('span').textContent = m; err.classList.remove('hidden'); } };
  const showOk  = m => { if (ok)  { ok.textContent = m; ok.classList.remove('hidden'); } };

  if (!email || !email.includes('@')) { showErr('Enter the email address on your account.'); return; }
  try {
    await sendPasswordResetEmail(auth, email);
    showOk('If an account uses that email, a reset link is on its way. Check your inbox (and spam).');
  } catch(e) {
    if (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-email') {
      showOk('If an account uses that email, a reset link is on its way. Check your inbox (and spam).');
    } else {
      console.error('sendPasswordReset failed:', e.code, e.message);
      showErr(e.message);
    }
  }
};

// ── One-time email migration prompt ───────────
window.maybePromptEmailMigration = function() {
  try {
    if (window._emailMigrateSkipped) return;
    const legacy = (window.S.authEmail || '').toLowerCase().endsWith('@circuitspractice.app');
    if (!legacy) return;
    const u = window.DB.users[window.S.user];
    const savedEmail = (u && u.notifPrefs && u.notifPrefs.email) || '';
    if (savedEmail && !savedEmail.endsWith('@circuitspractice.app')) return;
    const modal = document.getElementById('email-migrate-modal');
    if (!modal) { console.error('[email-migration] modal element not found'); return; }
    const inp = document.getElementById('em-email');
    if (inp) inp.value = savedEmail;
    document.getElementById('em-ok')?.classList.add('hidden');
    document.getElementById('em-err')?.classList.add('hidden');
    modal.classList.remove('hidden');
  } catch(e) { console.error('maybePromptEmailMigration failed:', e); }
};

window.openEmailMigrate = function() {
  const modal = document.getElementById('email-migrate-modal');
  if (!modal) return;
  const u   = window.DB.users[window.S.user];
  const inp = document.getElementById('em-email');
  if (inp) inp.value = (u && u.notifPrefs && u.notifPrefs.email) || '';
  document.getElementById('em-ok')?.classList.add('hidden');
  document.getElementById('em-err')?.classList.add('hidden');
  modal.classList.remove('hidden');
};

window.skipEmailMigrate  = function() { window._emailMigrateSkipped = true; closeEmailMigrate(); };
window.closeEmailMigrate = function() { document.getElementById('email-migrate-modal')?.classList.add('hidden'); };

window.submitEmailMigration = async function() {
  const email = (document.getElementById('em-email')?.value || '').trim().toLowerCase();
  const ok  = document.getElementById('em-ok');
  const err = document.getElementById('em-err');
  ok?.classList.add('hidden'); err?.classList.add('hidden');
  const showErr = m => { if (err) { err.querySelector('span').textContent = m; err.classList.remove('hidden'); } };
  const showOk  = m => { if (ok)  { ok.textContent = m; ok.classList.remove('hidden'); } };

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showErr('Enter a valid email address.'); return; }

  try {
    const u = window.DB.users[window.S.user];
    if (u) {
      const prev = u.notifPrefs || {};
      u.notifPrefs = {
        email,
        posts:         prev.posts !== undefined ? prev.posts : true,
        announcements: prev.announcements !== undefined ? prev.announcements : true,
        assignments:   prev.assignments !== undefined ? prev.assignments : true,
      };
      await saveUserOnly();
    }
    const _safePart = (window.S.user || '').replace(/\s+/g, '.').replace(/[^a-zA-Z0-9._%+\-]/g, '');
    localStorage.setItem('cp_legacy_' + email, _safePart + '@circuitspractice.app');
    window.S.authEmail = email;
    logAdminAction('set_login_email', { username: window.S.user });
    showOk('Done! You can now sign in with ' + email + '.');
    setTimeout(closeEmailMigrate, 2500);
  } catch(e) {
    console.error('submitEmailMigration failed:', e);
    showErr('Could not save — see console for details.');
  }
};

window.doRegister = async function() {
  console.log('[doRegister] START');
  hideAuthErr('r-err');
  const rOk = document.getElementById('r-ok');
  if (rOk) rOk.classList.add('hidden');

  const username = document.getElementById('r-user').value.trim();
  const email    = document.getElementById('r-email').value.trim();
  const pass     = document.getElementById('r-pass').value;
  const pass2    = document.getElementById('r-pass2').value;
  console.log('[doRegister] inputs — username:', username, 'email:', email, 'passLen:', pass.length);

  if (!username || username.length < 3) { showAuthErr('r-err', 'Username needs at least 3 characters.'); return; }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showAuthErr('r-err', 'Enter a valid email address.'); return; }
  if (pass.length < 6) { showAuthErr('r-err', 'Password needs 6+ characters.'); return; }
  if (pass !== pass2) { showAuthErr('r-err', 'Passwords do not match.'); return; }

  let cred = null;
  let registered = false;
  try {
    // The registerUser Cloud Function checks the username and creates the
    // profile, because students can't read or create user records themselves.
    // It needs a signed-in caller, so the Auth account comes first and is
    // rolled back in the catch below if the function refuses.
    window._suppressAuthObserver = true;
    console.log('[doRegister] observer suppressed — creating Firebase Auth account…');

    cred = await createUserWithEmailAndPassword(auth, email, pass);
    console.log('[doRegister] Auth account created — uid:', cred.user.uid);

    console.log('[doRegister] calling registerUser…');
    const { getFunctions, httpsCallable } = await import(
      'https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js'
    );
    await httpsCallable(getFunctions(app, 'us-central1'), 'registerUser')({ username });
    registered = true;
    console.log('[doRegister] profile created by server');

    if (!VERIFY_REQUIRED) {
      // Verification disabled — go straight into the app. The auth observer is
      // still suppressed at this point and would not fire on its own (the user
      // is already signed in from createUserWithEmailAndPassword), so we drive
      // the same entry sequence checkVerificationAndContinue() uses.
      vdbg('[doRegister] verification skipped — entering app directly. uid:', cred.user.uid,
           '| email:', email, '| emailVerified:', cred.user.emailVerified);

      window._suppressAuthObserver = false;
      document.getElementById('screen-auth')?.classList.add('hidden');
      document.getElementById('screen-verify')?.classList.add('hidden');

      const profile = await loadUserProfile(cred.user.uid);
      if (!profile) {
        console.error('[doRegister] loadUserProfile returned null right after write — aborting entry');
        showAuthErr('r-err', 'Account created but profile could not be loaded. Try signing in.');
        return;
      }
      vdbg('[doRegister] profile loaded — username:', profile.username,
           '| selfRegistered:', profile.selfRegistered);

      window.S.uid       = cred.user.uid;
      window.S.user      = profile.username;
      window.S.isAdmin   = !!profile.isAdmin;
      window.S.authEmail = cred.user.email || '';
      window.endGuest?.(cred.user.uid, profile);

      await loadSharedData();
      vdbg('[doRegister] shared data loaded — problems:', window.DB?.problems?.length,
           '| appReady:', !!window._appReady);

      const go = () => enterApp();
      if (window._appReady) go(); else window._pendingAuthUser = go;
      console.log('[doRegister] DONE — entered app without verification');
      return;
    }

    console.log('[doRegister] sending verification email to:', email);
    await sendEmailVerification(cred.user);
    console.log('[doRegister] verification email sent');

    document.getElementById('screen-auth').classList.add('hidden');
    document.getElementById('screen-verify').classList.remove('hidden');
    document.getElementById('verify-email-addr').textContent = email;
    console.log('[doRegister] showing #screen-verify — DONE');
  } catch (e) {
    console.error('[doRegister] FAILED:', e.code, e.message);
    if (cred && !registered) {
      // Leave nothing behind, so they can try again with the same email. The
      // profile delete covers a reply that got lost after the server wrote it.
      console.warn('[doRegister] rolling back Auth account:', cred.user.uid);
      await deleteDoc(doc(db, 'users', cred.user.uid)).catch(() => {});
      await cred.user.delete().catch(e2 => console.error('[doRegister] rollback FAILED:', e2.code, e2.message));
    }
    window._suppressAuthObserver = false;
    if (e.code === 'auth/email-already-in-use') {
      showAuthErr('r-err', 'That email is already registered — try signing in instead.');
    } else if (['functions/internal', 'functions/not-found', 'functions/unavailable', 'functions/deadline-exceeded'].includes(e.code)) {
      // Usually means registerUser isn't deployed.
      showAuthErr('r-err', "Registration isn't working right now, and no account was created. Try again later.");
    } else {
      showAuthErr('r-err', e.message);
    }
  }
};

window.resendVerificationEmail = async function() {
  console.log('[resendVerificationEmail] START — current user:', auth.currentUser?.uid);
  const okEl  = document.getElementById('verify-resend-ok');
  const errEl = document.getElementById('verify-resend-err');
  okEl.classList.add('hidden'); errEl.classList.add('hidden');
  try {
    if (!auth.currentUser) throw new Error('No signed-in user to resend to.');
    await sendEmailVerification(auth.currentUser);
    console.log('[resendVerificationEmail] sent OK');
    okEl.textContent = 'Verification email resent — check your inbox.';
    okEl.classList.remove('hidden');
  } catch (e) {
    console.error('[resendVerificationEmail] FAILED:', e.code, e.message);
    errEl.querySelector('span').textContent = e.message;
    errEl.classList.remove('hidden');
  }
};

window.checkVerificationAndContinue = async function() {
  console.log('[checkVerificationAndContinue] START — current user:', auth.currentUser?.uid);
  const errEl = document.getElementById('verify-resend-err');
  errEl.classList.add('hidden');
  try {
    if (!auth.currentUser) throw new Error('No signed-in user — please register again.');
    await reload(auth.currentUser);
    console.log('[checkVerificationAndContinue] reloaded — emailVerified:', auth.currentUser.emailVerified);
    if (!auth.currentUser.emailVerified) {
      errEl.querySelector('span').textContent = "Not verified yet — check your inbox and click the link first.";
      errEl.classList.remove('hidden');
      return;
    }
    console.log('[checkVerificationAndContinue] verified! Entering app…');
    document.getElementById('screen-verify').classList.add('hidden');
    window._suppressAuthObserver = false;

    const profile = await loadUserProfile(auth.currentUser.uid);
    if (!profile) { console.error('[checkVerificationAndContinue] loadUserProfile returned null'); return; }
    window.S.uid       = auth.currentUser.uid;
    window.S.user      = profile.username;
    window.S.isAdmin    = !!profile.isAdmin;
    window.S.authEmail = auth.currentUser.email || '';
    window.endGuest?.(auth.currentUser.uid, profile);
    await loadSharedData();
    const go = () => enterApp();
    if (window._appReady) go(); else window._pendingAuthUser = go;
    console.log('[checkVerificationAndContinue] DONE — entered app');
  } catch (e) {
    console.error('[checkVerificationAndContinue] FAILED:', e.code, e.message);
    errEl.querySelector('span').textContent = e.message;
    errEl.classList.remove('hidden');
  }
};

window.verifySignOutAndReturn = async function() {
  console.log('[verifySignOutAndReturn] signing out unverified user');
  window._suppressAuthObserver = false;
  window._holdAuthScreen = true;   // they want another account, not guest mode
  await signOut(auth);
  document.getElementById('screen-verify').classList.add('hidden');
  document.getElementById('screen-auth').classList.remove('hidden');
};

window.doLogout = async function() {
  // Solves are queued for up to 60s. Write them while we still have a uid.
  await _flushAttemptLog();
  await signOut(auth);
  // onAuthStateChanged handles UI reset
};

// ── Auth state observer ───────────────────────
window._suppressAuthObserver = false;

onAuthStateChanged(auth, async (firebaseUser) => {
  if (window._suppressAuthObserver) return;
  if (firebaseUser) {
    console.log('[authObserver] user signed in — uid:', firebaseUser.uid, '| email:', firebaseUser.email);

    // Load profile immediately regardless of app ready state
    const profile = await loadUserProfile(firebaseUser.uid);
    if (!profile) {
      console.error('[authObserver] loadUserProfile returned null — signing out');
      window._holdAuthScreen = true;
      showAuthErr('l-err', "Your profile couldn't be loaded. Try signing in again.");
      await signOut(auth);
      return;
    }

    // Gate self-registered accounts behind email verification. This check must
    // live here (not just in doRegister) because Firebase Auth sessions persist
    // across reloads — a user who closes/reloads the verify screen before
    // clicking the email link would otherwise sail straight into the app.
    if (VERIFY_REQUIRED && profile.selfRegistered && !firebaseUser.emailVerified) {
      console.warn('[authObserver] self-registered user NOT verified yet — uid:', firebaseUser.uid,
                    '| redirecting to verify screen instead of entering app');
      document.getElementById('screen-auth')?.classList.add('hidden');
      document.getElementById('screen-app')?.classList.add('hidden');
      const verifyScreen = document.getElementById('screen-verify');
      if (verifyScreen) {
        verifyScreen.classList.remove('hidden');
        const addrEl = document.getElementById('verify-email-addr');
        if (addrEl) addrEl.textContent = firebaseUser.email || '';
      }
      return;
    }
    if (!VERIFY_REQUIRED && profile.selfRegistered && !firebaseUser.emailVerified) {
      vdbg('[authObserver] verify gate BYPASSED (VERIFY_REQUIRED=false) — uid:', firebaseUser.uid,
           '| email:', firebaseUser.email, '| emailVerified:', firebaseUser.emailVerified,
           '— this user would have been blocked under the old rules');
    }
    console.log('[authObserver] verification check passed — selfRegistered:', !!profile.selfRegistered,
                '| emailVerified:', firebaseUser.emailVerified,
                '| VERIFY_REQUIRED:', VERIFY_REQUIRED);

    window.S.uid     = firebaseUser.uid;
    window.S.user    = profile.username;
    window.S.isAdmin = !!profile.isAdmin;
    window.S.authEmail = firebaseUser.email || '';
    window.endGuest?.(firebaseUser.uid, profile);

    console.log('[authObserver] window.S set — user:', window.S.user,
                '| isAdmin:', window.S.isAdmin,
                '| uid:', window.S.uid);

    // Cache email → Firebase Auth address mapping for future logins.
    const _contactEmail = profile.notifPrefs?.email || '';
    if (_contactEmail && _contactEmail !== firebaseUser.email) {
      localStorage.setItem('cp_legacy_' + _contactEmail.toLowerCase(), firebaseUser.email);
    }

    if (analytics) {
      try {
        setUserId(analytics, firebaseUser.uid);
        setUserProperties(analytics, { is_admin: profile.isAdmin ? 'true' : 'false' });
      } catch(e) {}
    }
    track('login', { method: 'username' });

    console.log('[authObserver] calling loadSharedData…');
    await loadSharedData();
    console.log('[authObserver] loadSharedData complete — calling enterApp…');

    // enterApp() is defined in app.js which loads after firebase.js.
    const go = () => enterApp();
    if (window._appReady) {
      go();
    } else {
      window._pendingAuthUser = go;
    }

  } else {
    const wasSignedIn = !!window.S.uid;
    console.log('[authObserver] no user — wasSignedIn:', wasSignedIn, '| guest:', !!window.S.guest,
                '| hold:', !!window._holdAuthScreen);
    window._pendingAuthUser = null;

    if (wasSignedIn) {
      // Reload rather than reset field by field, so no grades, drafts or solve
      // marks from the account are left in memory for the next person.
      window.S.uid = null;
      track('logout');
      try { if (analytics) setUserId(analytics, null); } catch(e) {}
      location.reload();
      return;
    }
    if (window.S.guest) return;    // already in; leave whatever screen is open

    const showAuth = () => {
      document.getElementById('screen-app').classList.add('hidden');
      document.getElementById('screen-auth').classList.remove('hidden');
    };
    if (window._holdAuthScreen) { window._holdAuthScreen = false; showAuth(); return; }

    // startGuest() lives in guest.js. If that file failed to load, fall back to
    // the sign-in screen.
    const go = () => (window.startGuest ? window.startGuest() : showAuth());
    if (window._appReady) go(); else window._pendingAuthUser = go;
  }
});

// ── User management (admin) ───────────────────
window.renderUserMgmt = async function() {
  if (!window.S.isAdmin) {
    console.warn('[security] renderUserMgmt blocked — caller is not admin');
    return;
  }
  const wrap = document.getElementById('user-mgmt-list');
  wrap.innerHTML = '<div style="color:var(--text3);font-size:12px">Loading…</div>';
  const snap = await getDocs(collection(db, 'users'));
  const users = snap.docs.map(d => sanitizeUser({ uid: d.id, ...d.data() }));
  wrap.innerHTML = '';

  users.forEach(u => {
    const isSelf = u.username === window.S.user;
    const row = document.createElement('div');
    row.className = 'user-row';

    const unSpan = document.createElement('span');
    unSpan.className = 'un';
    unSpan.textContent = u.username;
    row.appendChild(unSpan);

    if (u.notifPrefs && typeof u.notifPrefs.email === 'string' && u.notifPrefs.email) {
      const em = document.createElement('span');
      em.style.cssText = 'font-size:11px;color:var(--text4);font-family:var(--mono)';
      em.textContent = u.notifPrefs.email;
      row.appendChild(em);
    }

    const pill = document.createElement('span');
    pill.className = u.isAdmin ? 'pill pill-admin' : 'pill';
    if (!u.isAdmin) pill.style.cssText = 'background:rgba(255,255,255,.04);color:var(--text3)';
    pill.textContent = u.isAdmin ? 'admin' : 'student';
    row.appendChild(pill);

    if (isSelf) {
      const you = document.createElement('span');
      you.style.cssText = 'font-size:11px;color:var(--text4)';
      you.textContent = '(you)';
      row.appendChild(you);
    } else {
      const toggleBtn = document.createElement('button');
      toggleBtn.className = 'btn btn-sm';
      toggleBtn.innerHTML = `<i class="ti ${u.isAdmin ? 'ti-shield-off' : 'ti-shield-check'}"></i>`;
      const toggleLabel = document.createTextNode(u.isAdmin ? ' Remove' : ' Make admin');
      toggleBtn.appendChild(toggleLabel);
      toggleBtn.addEventListener('click', () => toggleAdmin(u.uid, u.username, !u.isAdmin));
      row.appendChild(toggleBtn);

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-sm btn-red';
      delBtn.innerHTML = '<i class="ti ti-trash"></i>';
      delBtn.addEventListener('click', () => deleteUser(u.uid, u.username));
      row.appendChild(delBtn);
    }

    wrap.appendChild(row);
  });
};

window.toggleAdmin = async function(uid, username, makeAdmin) {
  if (!window.S.isAdmin) {
    console.warn('[security] toggleAdmin blocked — caller is not admin');
    return;
  }
  await setDoc(doc(db, 'users', uid), { isAdmin: makeAdmin }, { merge: true });
  logAdminAction(makeAdmin ? 'grant_admin' : 'revoke_admin', { targetUid: uid, targetUsername: username }).catch(() => {});
  renderUserMgmt();
};

window.deleteUser = async function(uid, username) {
  if (!window.S.isAdmin) {
    console.warn('[security] deleteUser blocked — caller is not admin');
    return;
  }
  if (!confirm(`Delete user "${username}"? This removes their profile AND their login account. This cannot be undone.`)) return;

  console.log('[deleteUser] requesting deletion — uid:', uid, 'username:', username);

  try {
    const { getFunctions, httpsCallable } = await import(
      'https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js'
    );
    const fns  = getFunctions(window._firebaseApp, 'us-central1');
    const call = httpsCallable(fns, 'deleteUserAccount');
    const res  = await call({ targetUid: uid, targetUsername: username });
    console.log('[deleteUser] Cloud Function result:', res.data);

    logAdminAction('delete_user', { targetUid: uid, targetUsername: username }).catch(() => {});
    renderUserMgmt();
    renderAnalytics();
  } catch (e) {
    console.error('[deleteUser] FAILED:', e.code, e.message);
    alert(`Failed to delete "${username}": ${e.message}`);
  }
};

// ── Admin: create account ─────────────────────
// Creating a user signs the browser in AS that user, so the admin has to be
// signed back in afterwards. Check the password BEFORE creating anything: a typo
// used to leave a stray account behind and sign the admin out.
const ACCOUNTS_BUILD_TAG = 'acct-2027-01-01-a';
if (window.ACCT_DEBUG === undefined) window.ACCT_DEBUG = true;
function acctdbg(...a) { if (window.ACCT_DEBUG) console.log('[accounts]', ...a); }
console.log('[BUILD] firebase.js account tools — build tag:', ACCOUNTS_BUILD_TAG);

// Returns '' if the password is right, otherwise a message to show the admin.
async function _checkAdminPass(email, pass) {
  try {
    await signInWithEmailAndPassword(auth, email, pass);
    acctdbg('admin password confirmed');
    return '';
  } catch (e) {
    console.warn('[accounts] admin password check failed:', e.code);
    if (e.code === 'auth/wrong-password' || e.code === 'auth/invalid-credential')
      return 'Your admin password is incorrect. No account was created.';
    return `Could not confirm your admin password (${e.code || e.message}). No account was created.`;
  }
}

window.adminCreateUser = async function() {
  const username  = document.getElementById('mu-user').value.trim();
  const email     = document.getElementById('mu-email')?.value.trim() || '';
  const pass      = document.getElementById('mu-pass').value;
  const isAdmin   = document.getElementById('mu-admin').checked;
  const err       = document.getElementById('mu-err');
  const ok        = document.getElementById('mu-ok');
  const showErr   = msg => { err.querySelector('span').textContent = msg; err.classList.remove('hidden'); };

  err.classList.add('hidden'); ok.classList.add('hidden');

  if (!username) { showErr('Enter a username.'); return; }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showErr('Enter a valid email address.'); return; }
  if (pass.length < 6) { showErr('Password must be at least 6 characters.'); return; }

  const adminEmail = auth.currentUser?.email;
  const adminPass  = document.getElementById('mu-admin-pass')?.value || '';
  if (!adminPass) { showErr('Re-enter your admin password to confirm account creation.'); return; }

  // Check username uniqueness
  try {
    const existingSnap = await getDocs(collection(db, 'users'));
    const taken = existingSnap.docs.some(d => d.data().username === username);
    if (taken) { showErr('A user with that username already exists.'); return; }
  } catch(e) { console.warn('username uniqueness check skipped:', e); }

  window._suppressAuthObserver = true;
  const passErr = await _checkAdminPass(adminEmail, adminPass);
  if (passErr) { window._suppressAuthObserver = false; showErr(passErr); return; }

  let createdUid = null;
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, pass);
    createdUid = cred.user.uid;
    // createUser signed us in as the student. Sign back in BEFORE writing the
    // profile: firestore.rules only lets an admin create one.
    await signInWithEmailAndPassword(auth, adminEmail, adminPass);
    await setDoc(doc(db, 'users', createdUid), {
      username, isAdmin, scores:{}, probScores:{}, streak:0, assignSubmissions:{},
      notifPrefs: { email, posts:true, announcements:true, assignments:true },
    });
    acctdbg('created', username, createdUid, '· admin:', isAdmin);
    logAdminAction('create_account', { uid: createdUid, username, isAdmin, hasEmail: true }).catch(() => {});
    ok.textContent = `"${username}" created. Email: ${email} — Password: ${pass}`;
    ok.classList.remove('hidden');
    ['mu-email','mu-user','mu-pass','mu-admin-pass'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('mu-admin').checked = false;
    renderUserMgmt();
  } catch(e) {
    console.error('adminCreateUser failed:', e.code, e.message);
    showErr(e.code === 'auth/email-already-in-use'
      ? 'An account with that email already exists.'
      : createdUid ? `The login for ${email} was created, but setup did not finish: ${e.message}` : e.message);
    // Never leave the browser signed in as the new student.
    if (createdUid && auth.currentUser?.uid === createdUid) {
      try { await signInWithEmailAndPassword(auth, adminEmail, adminPass); }
      catch (e2) {
        console.error('[accounts] could not sign admin back in:', e2.code);
        window._suppressAuthObserver = false;
        await signOut(auth);
      }
    }
  } finally {
    window._suppressAuthObserver = false;
  }
};

window.changePassword = async function() {
  const newP  = document.getElementById('cp-new').value;
  const newP2 = document.getElementById('cp-new2').value;
  const err = document.getElementById('cp-err');
  const ok  = document.getElementById('cp-ok');
  err.classList.add('hidden'); ok.classList.add('hidden');
  if (newP.length < 6) { err.querySelector('span').textContent = '6+ characters required.'; err.classList.remove('hidden'); return; }
  if (newP !== newP2)  { err.querySelector('span').textContent = 'Passwords do not match.'; err.classList.remove('hidden'); return; }
  try {
    const { updatePassword } = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js");
    await updatePassword(auth.currentUser, newP);
    ok.textContent = 'Password updated.';
    ok.classList.remove('hidden');
    ['cp-old','cp-new','cp-new2'].forEach(id => document.getElementById(id).value = '');
  } catch(e) {
    err.querySelector('span').textContent = e.code === 'auth/requires-recent-login'
      ? 'Please sign out and sign back in, then try again.'
      : e.message;
    err.classList.remove('hidden');
  }
};

// ── Batch create accounts ─────────────────────
function _batchGenPassword() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({length:10}, () => chars[Math.floor(Math.random()*chars.length)]).join('');
}

function _parseBatchCSV() {
  return (document.getElementById('batch-csv')?.value || '').split('\n')
    .map(r => r.trim())
    .filter(Boolean)
    .map(r => {
      const [name, email] = r.split(',').map(s => s.trim());
      return { name, email, valid: !!name && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '') };
    });
}

// Preview button in index.html. Lists what will happen, then offers Create.
window.batchPreviewCSV = function() {
  if (!window.S.isAdmin) { console.warn('[security] batchPreviewCSV blocked'); return; }
  const wrap = document.getElementById('batch-preview');
  const rows = _parseBatchCSV();
  const good = rows.filter(r => r.valid).length;
  acctdbg('batch preview ·', rows.length, 'rows ·', good, 'valid');
  if (!rows.length) { wrap.innerHTML = '<div style="margin-top:10px;font-size:12px;color:var(--red)">Paste at least one line: Name,Email</div>'; return; }
  wrap.innerHTML = `
    <div style="margin-top:10px;max-height:220px;overflow:auto;border:1px solid var(--border)">
      <table class="dash-table"><thead><tr><th>Name</th><th>Email</th><th></th></tr></thead><tbody>
      ${rows.map(r => `<tr><td>${escHtml(r.name)}</td><td>${escHtml(r.email)}</td>
        <td style="color:${r.valid ? 'var(--green)' : 'var(--red)'}">${r.valid ? 'Ready' : 'Skipped: needs a name and valid email'}</td></tr>`).join('')}
      </tbody></table>
    </div>
    <button class="btn btn-sm btn-accent" id="batch-go" style="margin-top:10px" ${good ? '' : 'disabled'}>Create ${good} account${good === 1 ? '' : 's'}</button>`;
  document.getElementById('batch-go').addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try { await window.batchCreateUsers(); }
    catch (e) { console.error('[accounts] batch aborted:', e); alert('Batch creation stopped: ' + e.message); }
    finally { window._suppressAuthObserver = false; btn.disabled = false; }
  });
};

window.batchCreateUsers = async function() {
  if (!window.S.isAdmin) { console.warn('[security] batchCreateUsers blocked'); return; }
  const log = document.getElementById('batch-log');
  if (!log) return;
  const addLog = (msg, color='var(--text)') => {
    const line = document.createElement('div');
    line.style.color = color;
    line.textContent = msg;
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  };
  log.innerHTML = '';
  log.style.display = 'block';

  const rows = _parseBatchCSV().filter(r => r.valid);

  if (!rows.length) { addLog('No valid rows found. Format: Full Name, email@example.com', 'var(--red)'); return; }

  const adminEmail = auth.currentUser?.email;
  const adminPass  = document.getElementById('batch-admin-pass')?.value || '';
  if (!adminPass) { addLog('Enter your admin password first.', 'var(--red)'); return; }

  addLog(`Starting batch creation of ${rows.length} account(s)…`, 'var(--text3)');

  const created = [], skipped = [], failed = [];
  const existingSnap = await getDocs(collection(db, 'users'));
  const existingEmails = new Set(existingSnap.docs.map(d => d.data().notifPrefs?.email).filter(Boolean));

  window._suppressAuthObserver = true;
  const passErr = await _checkAdminPass(adminEmail, adminPass);
  if (passErr) { window._suppressAuthObserver = false; addLog(passErr, 'var(--red)'); return; }

  for (let i = 0; i < rows.length; i++) {
    const { name, email } = rows[i];
    addLog(`[${i + 1}/${rows.length}] ${name} (${email})…`);

    if (existingEmails.has(email)) {
      addLog(`  → Skipped — account with this email already exists.`, 'var(--warn)');
      skipped.push({ name, email, reason: 'Email already in use' });
      continue;
    }

    const pass = _batchGenPassword();
    let newUid = null;
    let reason = '';
    try {
      newUid = (await createUserWithEmailAndPassword(auth, email, pass)).user.uid;
    } catch(e) {
      reason = e.code === 'auth/email-already-in-use'
        ? 'Email already in use'
        : (e.message || String(e));
    }

    // Creating the login signed us in as the student. Get back to the admin
    // account first: firestore.rules only lets an admin create a profile.
    try {
      await signInWithEmailAndPassword(auth, adminEmail, adminPass);
    } catch(e) {
      addLog(`FATAL: Could not re-authenticate as admin — stopping. (${e.message})`, 'var(--red)');
      failed.push({ name, email, reason: reason || 'Login was created, but not its profile' });
      break;
    }

    if (newUid) {
      try {
        await setDoc(doc(db, 'users', newUid), {
          username: name,
          isAdmin:  false,
          scores: {}, probScores: {}, streak: 0, assignSubmissions: {},
          notifPrefs: { email, posts: true, announcements: true, assignments: true },
        });
        logAdminAction('batch_create_account', { uid: newUid, username: name, email }).catch(() => {});
        created.push({ name, email, pass });
        existingEmails.add(email);
        addLog(`  → Created.`, 'var(--green)');
      } catch(e) {
        reason = `Login was created, but not its profile: ${e.message || e}`;
      }
    }
    if (reason) {
      addLog(`  → Failed: ${reason}`, 'var(--red)');
      failed.push({ name, email, reason });
    }
  }
  window._suppressAuthObserver = false;

  addLog(`Done. ${created.length} created, ${skipped.length} skipped, ${failed.length} failed.`,
    failed.length ? 'var(--warn)' : 'var(--green)');

  if (created.length) {
    const csv = ['Name,Email,Temp Password', ...created.map(r => `${r.name},${r.email},${r.pass}`)].join('\n');
    const blob = new Blob([csv], { type:'text/csv' });
    const a    = document.createElement('a');
    a.href     = URL.createObjectURL(blob);
    a.download = 'new_accounts.csv';
    a.click();
  }
  document.getElementById('batch-admin-pass').value = '';
  renderUserMgmt();
};
