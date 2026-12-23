import { base64url } from 'jose';
import { digest, open, pendingLifetime, pendingType, seal, stateLifetime } from './cookies.js';
import { backlogSite, callback, completePath, cookie, reply, sessionCookie, stateCookie } from '../http.js';
import { authorize, exchange, grantQuery, membership, profile } from './access.js';

const completionKey = stateHash => 'complete:' + stateHash;
const now = () => Math.floor(Date.now() / 1000);

export function configured(env) {
  return backlogSite.test(env.BACKLOG_ORIGIN) && /^[0-9a-f]{64}$/.test(env.SESSION_KEY) &&
    !!env.BACKLOG_CLIENT_ID?.trim() && !!env.BACKLOG_CLIENT_SECRET?.trim();
}

function setCookie(response, name, value = '', lifetime = 0) {
  response.headers.append('Set-Cookie', name + '=' + value + '; Max-Age=' + lifetime +
    '; Path=/; HttpOnly; Secure; SameSite=Lax');
  return response;
}

function redirect(url) {
  const response = reply('', 303, 'text/plain');
  response.headers.set('Location', url);
  return response;
}

export async function start(env) {
  const state = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const target = new URL('/OAuth2AccessRequest.action', env.BACKLOG_ORIGIN);
  target.search = new URLSearchParams({
    response_type: 'code', client_id: env.BACKLOG_CLIENT_ID, redirect_uri: env.PUBLIC_ORIGIN + callback, state,
  });
  const value = await seal(env, stateCookie, { state, challenge: await digest(state) }, now() + stateLifetime);
  return setCookie(redirect(target.href), stateCookie, value, stateLifetime);
}

async function revoke(req, env) {
  const value = cookie(req, sessionCookie);
  if (value && await open(env, sessionCookie, value)) {
    await env.DB.prepare('UPDATE oauth_sessions SET session_hash = NULL WHERE session_hash = ?')
      .bind(await digest(value)).run();
  }
}

export async function finish(req, env) {
  let claimed = false;
  function go(path) {
    const response = setCookie(redirect(env.PUBLIC_ORIGIN + path), stateCookie);
    return claimed ? setCookie(response, sessionCookie) : response;
  }
  if (!configured(env)) return go('/login/error');
  try {
    const params = new URL(req.url).searchParams;
    const claims = await open(env, stateCookie, cookie(req, stateCookie));
    if (!claims?.state || params.getAll('state').length !== 1 || params.get('state') !== claims.state) {
      return go('/login/error');
    }
    // Require the initiating browser before writing to D1. A second callback cannot reuse a claim.
    const { challenge } = claims;
    const claim = await env.DB.prepare(
      'INSERT OR IGNORE INTO oauth_sessions (challenge, expires_at) VALUES (?, ?) RETURNING 1 AS claimed'
    ).bind(challenge, claims.exp).first();
    if (!claim) return go('/login/error');
    // A failed account switch must not silently restore the previous user's session.
    await revoke(req, env);
    claimed = true;
    if (params.has('error')) return go('/login/denied');
    const code = params.get('code');
    if (params.getAll('code').length !== 1 || !code || code.length > 2048 || /[\s\x00-\x1f]/.test(code)) {
      return go('/login/error');
    }
    const { access, expires } = await exchange(env, code, env.PUBLIC_ORIGIN + callback);
    const user = { ...await profile(env, access), access };
    // The browser carries this short-lived credential through one fixed redirect.
    // Its authenticated type cannot be used as a session or as a new OAuth state.
    const until = Math.min(claims.exp, expires, now() + pendingLifetime);
    const pending = await seal(env, pendingType, { user, expires, challenge: completionKey(challenge) }, until);
    const response = setCookie(redirect(env.PUBLIC_ORIGIN + completePath), stateCookie, pending, until - now());
    return cookie(req, sessionCookie) ? setCookie(response, sessionCookie) : response;
  } catch {
    // Never render a provider message, token, query string or authorization code in the browser.
    return go('/login/error');
  }
}

export async function complete(req, env) {
  const go = path => setCookie(redirect(env.PUBLIC_ORIGIN + path), stateCookie);
  try {
    if (!configured(env) || cookie(req, sessionCookie)) return go('/login/error');
    const credential = cookie(req, stateCookie);
    const pending = await open(env, pendingType, credential);
    if (!pending) return go('/login/error');
    const { user, expires, exp, challenge } = pending;
    if (!await authorize(env, user, { pendingChallenge: challenge })) return go('/login/denied');
    const value = await seal(env, sessionCookie, user, expires);
    // Only one completion can create a session. Logout retains the challenge, even
    // if it arrives during the live membership check or before this insert.
    const saved = await env.DB.prepare(`
      INSERT OR IGNORE INTO oauth_sessions (challenge, session_hash, expires_at)
      SELECT ?, ?, ? WHERE unixepoch() < ?
    `).bind(challenge, await digest(value), expires, exp).run();
    const ttl = expires - now();
    if (saved.meta.changes !== 1 || ttl <= 0) return go('/login/error');
    return setCookie(go('/'), sessionCookie, value, ttl);
  } catch {
    return go('/login/error');
  }
}

export async function session(req, env, { projectId, live = false } = {}) {
  const value = cookie(req, sessionCookie);
  const user = await open(env, sessionCookie, value);
  if (!user?.access || !Number.isSafeInteger(user.id) || user.id < 1) return null;
  // Read revocation and grants in one D1 transaction. A revoked session never contacts Backlog.
  const hash = await digest(value);
  const { results } = await grantQuery(env, user, { projectId, sessionHash: hash }).all();
  if (!results.length) return null;
  const member = results[0].id === null ? null : await membership(env, user, results, live);
  return { user, hash, member };
}

export async function logout(req, env, response = reply({ ok: true })) {
  await revoke(req, env);
  const credential = cookie(req, stateCookie);
  const pending = await open(env, pendingType, credential);
  // The original state may still be in the browser while a callback is in flight.
  const state = !pending && await open(env, stateCookie, credential);
  if (pending || state) {
    const challenge = pending ? pending.challenge : completionKey(state.challenge);
    await env.DB.prepare(`
      INSERT INTO oauth_sessions (challenge, expires_at) VALUES (?, ?)
      ON CONFLICT(challenge) DO UPDATE SET session_hash = NULL
    `).bind(challenge, (pending || state).exp).run();
  }
  return setCookie(setCookie(response, stateCookie), sessionCookie);
}
