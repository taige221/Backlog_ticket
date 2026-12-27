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

async function requestToken(env, grant) {
  const issued = Math.floor(Date.now() / 1000);
  const response = await fetch(env.BACKLOG_ORIGIN + '/api/v2/oauth2/token', {
    redirect: 'manual', signal: AbortSignal.timeout(8000),
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...grant, client_id: env.BACKLOG_CLIENT_ID, client_secret: env.BACKLOG_CLIENT_SECRET,
    }).toString(),
  });
  if (response.status === 401 || (response.status === 400 &&
      (await response.json().catch(() => null))?.error === 'invalid_grant')) throw new Unauthorized();
  if (response.status !== 200) throw new Error('Backlog unavailable');
  const token = await response.json();
  const refresh = token?.refresh_token ?? grant.refresh_token;
  if (token?.token_type?.toLowerCase() !== 'bearer' || typeof token.access_token !== 'string' ||
      !/^[\x21-\x7e]{1,1800}$/.test(token.access_token) || !Number.isSafeInteger(token.expires_in) ||
      (refresh !== undefined && (typeof refresh !== 'string' || !/^[\x21-\x7e]{1,1800}$/.test(refresh))) ||
      token.expires_in < 1) throw new Unauthorized();
  const lifetime = Math.min(sessionLifetime, token.expires_in);
  const expires = issued + lifetime;
  return { access: token.access_token, refresh, expires, refreshAt: expires - Math.min(90, Math.floor(lifetime / 3)) };
}

export function exchange(env, code, redirectUri) {
  return requestToken(env, { grant_type: 'authorization_code', redirect_uri: redirectUri, code });
}

export function refreshAccess(env, refresh) {
  return requestToken(env, { grant_type: 'refresh_token', refresh_token: refresh });
}

export const bearer = access => ({ headers: { Authorization: 'Bearer ' + access } });

export async function profile(env, access) {
  const me = await backlog(env, 'users/myself', bearer(access));
  if (!Number.isSafeInteger(me?.id) || me.id <= 0 || typeof me.name !== 'string' ||
      !me.name.trim() || me.name.length > 255) throw new Unauthorized();
  const account = [me.userId, me.nulabAccount?.uniqueId].find(value =>
    typeof value === 'string' && value.trim() && value.length <= 255);
  return { id: me.id, name: me.name, account: account?.trim() ?? null };
}

// These are candidate projects. OAuth completion and every API request still verify
// live Backlog membership. An explicit user grant (even a disabled one) takes
// precedence. Source access also requires a personal or project repository grant.
export const workbenchGrant = `FROM projects p
  JOIN (SELECT ? AS environment, ? AS issuer, ? AS audience, ? AS subject, ? AS user_id) v
    ON p.site=v.issuer
  LEFT JOIN grants g ON g.environment=v.environment AND g.issuer=v.issuer AND g.audience=v.audience
    AND g.project_id=p.id AND g.subject=v.subject
  LEFT JOIN project_member_grants m ON m.environment=v.environment AND m.issuer=v.issuer AND m.audience=v.audience
    AND m.project_id=p.id AND m.project_key=p.project_key AND m.backlog_project_id=p.backlog_project_id
  WHERE p.enabled=1 AND p.backlog_project_id IS NOT NULL
    AND ((g.subject IS NULL AND m.enabled=1)
      OR (g.enabled=1 AND g.backlog_user_id=v.user_id AND typeof(g.backlog_user_id)='integer'))`;

export function grantQuery(env, user, { projectId, pendingChallenge, sessionHash } = {}) {
  const args = [env.TICKET_ENV, env.BACKLOG_ORIGIN, env.PUBLIC_ORIGIN, String(user.id), user.id];
  if (projectId) args.push(projectId);
  if (pendingChallenge) args.push(pendingChallenge);
  const allowed = `
    SELECT p.id, p.project_key, p.backlog_project_id
    ${workbenchGrant}
      ` + (projectId ? ' AND p.id = ?' : '') +
      // Skip the upstream membership request for an already consumed or cancelled login.
      (pendingChallenge ? ' AND NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE challenge = ?)' : '') +
      ' ORDER BY p.project_key, p.id';
  if (sessionHash === undefined) return env.DB.prepare(allowed).bind(...args);
  // No row = revoked session. A single NULL grant = signed in but not on the allowlist.
  return env.DB.prepare(`SELECT allowed.*, s.token_box, s.refresh_until FROM oauth_sessions AS s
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
