/* functions/login.js — sign in with a username on accounts that use a real email.

   Firebase Auth only knows emails. The oldest accounts use
   username@circuitspractice.app, so the browser can work theirs out. Everyone
   else (self-registered, CSV import, made in the Admin panel) signed up with a
   real email, and only the server can look up which one.

   The email is returned ONLY if the password is right. Otherwise anyone could
   type a username and learn that student's email address.

   Deploy on its own:
     firebase deploy --only functions:loginWithUsername
*/

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getFirestore }       = require('firebase-admin/firestore');
const { getAuth }            = require('firebase-admin/auth');

const LOGIN_BUILD_TAG = 'login-2027-01-01-a';

// The public web key from js/firebase.js. It identifies the project; it isn't a secret.
const WEB_API_KEY = 'AIzaSyDjZjWJm4XVDMHo0rnEdxZzKwDSS0ie2KQ';
const SITE        = 'https://circuitspractice.org/';

// The Admin SDK can't check passwords, so ask the same endpoint the browser uses.
// Firebase's own lockout for repeated wrong passwords applies here too.
async function passwordMatches(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_API_KEY}`,
    {
      method: 'POST',
      // Referer: in case the key is ever restricted to the site's address.
      headers: { 'Content-Type': 'application/json', Referer: SITE },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  if (res.ok) return true;
  const body = await res.json().catch(() => ({}));
  const code = body.error?.message || `HTTP ${res.status}`;
  if (/^(INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND|USER_DISABLED)/.test(code)) return false;
  if (/^TOO_MANY_ATTEMPTS/.test(code)) {
    throw new HttpsError('resource-exhausted', 'Too many tries. Wait a few minutes, then try again.');
  }
  console.error('[loginWithUsername] password check FAILED:', code);
  throw new HttpsError('internal', 'Sign-in is not working right now.');
}

exports.loginWithUsername = onCall({ enforceAppCheck: false, cors: true, maxInstances: 5 }, async (request) => {
  const { username, password } = request.data || {};
  if (typeof username !== 'string' || typeof password !== 'string' ||
      !username.trim() || !password || username.length > 200 || password.length > 4096) {
    throw new HttpsError('invalid-argument', 'Enter your username and password.');
  }

  // CSV imports use full names, so two students can share one. Try each.
  const snap = await getFirestore().collection('users')
    .where('username', '==', username.trim()).limit(5).get();
  console.log('[loginWithUsername]', LOGIN_BUILD_TAG, '— profiles with that username:', snap.docs.length);

  for (const d of snap.docs) {
    const user = await getAuth().getUser(d.id).catch(e => {
      console.warn('[loginWithUsername] profile has no login:', d.id, e.code);
      return null;
    });
    if (user?.email && await passwordMatches(user.email, password)) {
      console.log('[loginWithUsername] matched uid:', d.id);
      return { email: user.email };
    }
  }
  // Same answer for a wrong password and an unknown username.
  throw new HttpsError('unauthenticated', 'Username or password incorrect.');
});
