import { base64url } from 'jose';
import { digest, open, pendingLifetime, pendingType, seal, sessionLifetime, stateLifetime, tokenType } from './cookies.js';
import { backlogSite, callback, completePath, cookie, reply, sessionCookie, stateCookie } from '../http.js';
import { authorize, exchange, grantQuery, membership, profile, refreshAccess, Unauthorized } from './access.js';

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
    await env.DB.prepare('UPDATE oauth_sessions SET session_hash = NULL, token_box = NULL, refresh_until = 0 WHERE session_hash = ?')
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
    const tokens = await exchange(env, code, env.PUBLIC_ORIGIN + callback);
    const { account, ...user } = await profile(env, tokens.access);
    const expires = tokens.refresh ? now() + sessionLifetime : tokens.expires;
    const value = await seal(env, sessionCookie, user, expires);
    // Keep even large token pairs out of cookies. Only the original cookie and Worker
    // key together can open this box. The state row has no active session hash.
    const box = await seal(env, tokenType, tokens, expires, value);
    const until = Math.min(claims.exp, tokens.expires, now() + pendingLifetime);
    const pending = await seal(env, pendingType, { value, challenge, account }, until);
    await env.DB.prepare(`
      UPDATE oauth_sessions SET token_box = ? WHERE challenge = ?
      AND NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE challenge = ?)
    `).bind(box, challenge, completionKey(challenge)).run();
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
    if (!pending?.value) return go('/login/error');
    const { value, exp } = pending;
    const challenge = completionKey(pending.challenge);
    const user = await open(env, sessionCookie, value);
    const box = await env.DB.prepare('SELECT token_box FROM oauth_sessions WHERE challenge = ?')
      .bind(pending.challenge).first('token_box');
    const tokens = await open(env, tokenType, box, value);
    if (!user || !tokens || tokens.expires <= now()) return go('/login/denied');
    user.access = tokens.access;
    if (!await authorize(env, user, { pendingChallenge: challenge })) return go('/login/denied');
    // Only one completion can create a session. Logout retains the challenge, even
    // if it arrives during the live membership check or before this insert.
    const hash = await digest(value);
    const [saved] = await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO oauth_sessions (challenge, session_hash, expires_at, token_box)
        SELECT ?, ?, ?, token_box FROM oauth_sessions
        WHERE challenge = ? AND token_box IS NOT NULL AND unixepoch() < ?
      `).bind(challenge, hash, user.exp, pending.challenge, exp),
      // Only the winning completion has both the new session and an unconsumed
      // pending credential. This batch consumes it before any replay can run.
      env.DB.prepare(`
        INSERT INTO login_summary (environment, issuer, audience, backlog_user_id, account,
          display_name, first_login_at, last_login_at, login_count)
        SELECT ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch(), 1 FROM oauth_sessions
        WHERE challenge = ? AND token_box IS NOT NULL
          AND EXISTS (SELECT 1 FROM oauth_sessions WHERE challenge = ? AND session_hash = ?)
        ON CONFLICT(environment, issuer, audience, backlog_user_id) DO UPDATE SET
          account = excluded.account, display_name = excluded.display_name,
          last_login_at = excluded.last_login_at, login_count = login_count + 1
      `).bind(env.TICKET_ENV, env.BACKLOG_ORIGIN, env.PUBLIC_ORIGIN, user.id,
        pending.account ?? null, user.name, pending.challenge, challenge, hash),
      env.DB.prepare('UPDATE oauth_sessions SET token_box = NULL WHERE challenge = ?').bind(pending.challenge),
    ]);
    const ttl = user.exp - now();
    if (saved.meta.changes !== 1 || ttl <= 0) return go('/login/error');
    return setCookie(go('/'), sessionCookie, value, ttl);
  } catch {
    return go('/login/error');
  }
}

// Serialize refresh across tabs and Worker instances. Never extend the session or
// change its hash: queued jobs, submission previews and logout all use that hash.
async function rotate(env, user, hash, value, box, refresh) {
  const lease = await env.DB.prepare(`
    UPDATE oauth_sessions SET refresh_until = unixepoch() + 25
    WHERE session_hash = ? AND token_box = ? AND expires_at > unixepoch()
      AND refresh_until <= unixepoch() RETURNING refresh_until
  `).bind(hash, box).first('refresh_until');
  if (!lease) return false;
  const owned = 'session_hash = ? AND token_box = ? AND refresh_until = ? AND expires_at > unixepoch()';
  try {
    const next = await refreshAccess(env, refresh);
    // Save a rotated refresh token even if the subsequent identity check is offline.
    // No project or ticket request can use it until the account is verified.
    const updated = await seal(env, tokenType, { ...next, verify: true }, user.exp, value);
    await env.DB.prepare('UPDATE oauth_sessions SET token_box = ?, refresh_until = 0 WHERE ' + owned)
      .bind(updated, hash, box, lease).run();
    return true;
  } catch (error) {
    // A late failure must not revoke a different refresh owner's new tokens.
    const clear = error instanceof Unauthorized ? 'session_hash = NULL, token_box = NULL, ' : '';
    const result = await env.DB.prepare('UPDATE oauth_sessions SET ' + clear + 'refresh_until = 0 WHERE ' + owned)
      .bind(hash, box, lease).run();
    if (result.meta.changes) throw error;
    return false;
  }
}

export async function session(req, env, { projectId, live = false } = {}) {
  const value = cookie(req, sessionCookie);
  const user = await open(env, sessionCookie, value);
  if (!Number.isSafeInteger(user?.id) || user.id < 1) return null;
  // Read revocation and grants in one D1 transaction. A revoked session never contacts Backlog.
  const hash = await digest(value);
  const query = grantQuery(env, user, { projectId, sessionHash: hash });
  for (let wait = 0; wait < 14; wait++) {
    const { results } = await query.all();
    const row = results[0];
    if (!row || user.exp <= now()) return null;
    if (row.id === null) return { user, hash, member: null };
    // Pre-upgrade cookies carry their own access token and keep their original expiry.
    if (!user.access && !row.token_box) return null;
    if (live && !user.access) {
      const tokens = await open(env, tokenType, row.token_box, value);
      if (!tokens || tokens.exp !== user.exp) return null;
      if (tokens.refresh && tokens.expires < user.exp && tokens.refreshAt <= now()) {
        if (row.refresh_until > now() ||
            !await rotate(env, user, hash, value, row.token_box, tokens.refresh)) {
          await new Promise(resolve => setTimeout(resolve, Math.min(1000, 100 * 2 ** wait)));
        }
        // Re-read revocation, project grants and the winning token together.
        continue;
      }
      if (tokens.expires <= now()) return null;
      if (tokens.verify) {
        if ((await profile(env, tokens.access)).id !== user.id) throw new Unauthorized();
        const checked = await seal(env, tokenType, { ...tokens, verify: false }, user.exp, value);
        await env.DB.prepare(`
          UPDATE oauth_sessions SET token_box = ?
          WHERE session_hash = ? AND token_box = ? AND expires_at > unixepoch()
        `).bind(checked, hash, row.token_box).run();
        continue;
      }
      user.access = tokens.access;
    }
    return { user, hash, member: await membership(env, user, results, live) };
  }
  throw new Error('Backlog refresh busy');
}

export async function logout(req, env, response = reply({ ok: true })) {
  await revoke(req, env);
  const credential = cookie(req, stateCookie);
  const pending = await open(env, pendingType, credential);
  // The original state may still be in the browser while a callback is in flight.
  const state = !pending && await open(env, stateCookie, credential);
  if (pending || state) {
    const { challenge, exp } = pending || state;
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO oauth_sessions (challenge, expires_at) VALUES (?, ?)
        ON CONFLICT(challenge) DO UPDATE SET session_hash = NULL, token_box = NULL, refresh_until = 0
      `).bind(completionKey(challenge), exp),
      env.DB.prepare('UPDATE oauth_sessions SET token_box = NULL WHERE challenge = ?').bind(challenge),
    ]);
  }
  return setCookie(setCookie(response, stateCookie), sessionCookie);
}
