import { projectKey } from '../../src/core/fields.js';
import { sessionLifetime } from './cookies.js';

export class Unauthorized extends Error {}
export class Forbidden extends Error {}

// Only send credentials to the configured space. A redirect must never carry them to another host.
export async function backlog(env, path, options) {
  return (await backlogResponse(env, path, options)).json();
}

export async function backlogResponse(env, path, options) {
  const response = await fetch(env.BACKLOG_ORIGIN + '/api/v2/' + path, {
    ...options, redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401) throw new Unauthorized();
  if (response.status === 403) throw new Forbidden();
  if (response.status !== 200) throw new Error('Backlog unavailable');
  return response;
}

export async function exchange(env, code, redirectUri) {
  const token = await backlog(env, 'oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: env.BACKLOG_CLIENT_ID, client_secret: env.BACKLOG_CLIENT_SECRET,
      redirect_uri: redirectUri, code,
    }).toString(),
  });
  if (token?.token_type?.toLowerCase() !== 'bearer' || typeof token.access_token !== 'string' ||
      !/^[\x21-\x7e]{1,1800}$/.test(token.access_token) || !Number.isSafeInteger(token.expires_in) ||
      token.expires_in < 1) throw new Unauthorized();
  // No refresh token is retained. The user signs in again after at most one hour.
  return { access: token.access_token, expires: Math.floor(Date.now() / 1000) + Math.min(sessionLifetime, token.expires_in) };
}

export const bearer = access => ({ headers: { Authorization: 'Bearer ' + access } });

export async function profile(env, access) {
  const me = await backlog(env, 'users/myself', bearer(access));
  if (!Number.isSafeInteger(me?.id) || me.id <= 0 || typeof me.name !== 'string' ||
      !me.name.trim() || me.name.length > 255) throw new Unauthorized();
  return { id: me.id, name: me.name };
}

// No trust in account names, emails, project keys alone, or grants from the previous identity provider.
export function grantQuery(env, user, { projectId, pendingChallenge, sessionHash } = {}) {
  const args = [env.TICKET_ENV, env.BACKLOG_ORIGIN, env.PUBLIC_ORIGIN, String(user.id), user.id];
  if (projectId) args.push(projectId);
  if (pendingChallenge) args.push(pendingChallenge);
  const allowed = `
    SELECT p.id, p.project_key, p.backlog_project_id
    FROM grants g JOIN projects p ON p.id = g.project_id AND p.site = g.issuer
    WHERE g.environment = ? AND g.issuer = ? AND g.audience = ? AND g.subject = ?
      AND g.backlog_user_id = ? AND typeof(g.backlog_user_id) = 'integer'
      AND g.enabled = 1 AND p.enabled = 1 AND p.backlog_project_id IS NOT NULL
      ` + (projectId ? ' AND p.id = ?' : '') +
      // Skip the upstream membership request for an already consumed or cancelled login.
      (pendingChallenge ? ' AND NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE challenge = ?)' : '') +
      ' ORDER BY p.project_key, p.id';
  if (sessionHash === undefined) return env.DB.prepare(allowed).bind(...args);
  // No row = revoked session. A single NULL grant = signed in but not on the allowlist.
  return env.DB.prepare(`SELECT allowed.* FROM oauth_sessions AS s
    LEFT JOIN (${allowed}) AS allowed ON 1
    WHERE s.session_hash = ? AND s.expires_at > unixepoch()
    ORDER BY allowed.project_key, allowed.id`).bind(...args, sessionHash);
}

export async function authorize(env, user, options = {}) {
  const { results } = await grantQuery(env, user, options).all();
  return membership(env, user, results, options.live);
}

export async function membership(env, user, results, live = true) {
  if (!results.length) return null;
  // Static shell assets contain no user data. Every JSON response also requires live membership.
  if (!live) return true;
  const joined = await backlog(env, 'projects?all=false&archived=false', bearer(user.access));
  if (!Array.isArray(joined)) throw new Error('Invalid project list');
  const byId = results.length === 1 ? null : new Map(joined.map(item => [item.id, item]));
  const projects = [];
  for (const row of results) {
    const item = byId ? byId.get(row.backlog_project_id) : joined.find(p => p.id === row.backlog_project_id);
    if (!item || item.archived !== false || item.projectKey !== row.project_key ||
        typeof item.name !== 'string' || !item.name.trim() || !/^[\w-]{1,64}$/.test(row.id)) continue;
    const project = { id: row.id, key: projectKey(row.project_key), name: item.name };
    if (['markdown', 'backlog'].includes(item.textFormattingRule)) project.textFormattingRule = item.textFormattingRule;
    // Bind further reads to the verified Backlog ID without adding it to browser responses.
    Object.defineProperty(project, 'backlogProjectId', { value: row.backlog_project_id });
    projects.push(project);
  }
  return projects.length ? { name: user.name, projects } : null;
}
