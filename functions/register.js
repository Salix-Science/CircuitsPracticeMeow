/* functions/register.js — creates a student's profile when they register.

   The browser used to do this itself, which meant it had to be able to search
   every user record (to see if a username was taken) and to write its own
   profile (so it could arrive pre-filled with forged grades). Now only the
   server creates self-registered profiles, and firestore.rules blocks both.

   Deploy on its own, without touching the other live functions:
     firebase deploy --only functions:registerUser
*/

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getFirestore }       = require('firebase-admin/firestore');
const { getAuth }            = require('firebase-admin/auth');

const REGISTER_BUILD_TAG = 'register-2027-01-01-a';

// A profile can only be created for a login made moments ago. Without this, a
// student could delete their record and make a blank one to clear a wrong
// answer and get their attempts back.
const MAX_LOGIN_AGE_MS = 10 * 60 * 1000;

exports.registerUser = onCall({ enforceAppCheck: false, cors: true }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in to register.');
  const uid   = request.auth.uid;
  const email = request.auth.token.email;
  if (!email) throw new HttpsError('failed-precondition', 'No email is set on this account.');

  const raw = request.data?.username;
  const username = typeof raw === 'string' ? raw.trim() : '';
  if (username.length < 3 || username.length > 40) {
    throw new HttpsError('invalid-argument', 'Username needs 3 to 40 characters.');
  }
  if (/[<>]/.test(username)) {
    throw new HttpsError('invalid-argument', "Username can't contain < or >.");
  }

  const login = await getAuth().getUser(uid);
  const age   = Date.now() - Date.parse(login.metadata.creationTime);
  console.log('[registerUser]', REGISTER_BUILD_TAG, '— uid:', uid, '| login age (s):', Math.round(age / 1000));
  if (!(age < MAX_LOGIN_AGE_MS)) {
    console.warn('[registerUser] BLOCKED — login is too old to register:', uid);
    throw new HttpsError('failed-precondition', 'This login was created earlier. Contact your instructor.');
  }

  const db  = getFirestore();
  const ref = db.collection('users').doc(uid);
  // A transaction, so two people can't claim the same username at once.
  await db.runTransaction(async (tx) => {
    const mine  = await tx.get(ref);
    const taken = await tx.get(db.collection('users').where('username', '==', username).limit(1));
    if (mine.exists)  throw new HttpsError('failed-precondition', 'This account is already registered.');
    if (!taken.empty) throw new HttpsError('already-exists', 'That username is already taken.');
    tx.create(ref, {
      username, isAdmin: false, selfRegistered: true,
      scores: {}, probScores: {}, streak: 0,
      assignSubmissions: {}, assignAttempts: {},
      notifPrefs: { email, posts: true, announcements: true, assignments: true },
    });
  });
  console.log('[registerUser] profile created — uid:', uid, '| username:', username);
  return { username };
});
