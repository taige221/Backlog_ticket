import { digest } from './cookies.js';
import { workbenchGrant } from './access.js';

export const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
export const now = () => Math.floor(Date.now() / 1000);
export const day = 86400;
export const hash = value => digest(JSON.stringify(value));
export const fileList = files => hash(files.map(({ name, size }) => JSON.stringify([name, size])).sort());

export function checkPreview(ok) {
  check(ok, '预览已过期、被替换或登录已变更，请重新预览。', 'PREVIEW_EXPIRED');
}

export function check(ok, message = '提交参数无效，请重新预览。', code = 'SUBMISSION_INVALID') {
  if (!ok) throw Object.assign(new Error(message), { status: 422, code });
}

export function only(body, keys) {
  check(Object.keys(body).every(key => keys.includes(key)));
}

// Revoke a stale login or project grant even if it changed during a metadata
// lookup. The check and reservation for each external write are one statement.
export const authorized = `
  EXISTS (SELECT 1 FROM oauth_sessions WHERE session_hash=? AND expires_at>unixepoch())
  AND EXISTS (SELECT 1 ${workbenchGrant}
    AND p.id=? AND p.backlog_project_id=? AND p.project_key=?)`;
export function auth({ session, environment, site, origin, userId, project, remoteId, projectKey }) {
  return [session, environment, site, origin, String(userId), userId, project, remoteId, projectKey];
}

export function link(scope, key) {
  if (typeof key !== 'string' || !new RegExp('^' + scope.projectKey + '-[1-9][0-9]*$').test(key)) return {};
  return { key, url: scope.site + '/view/' + key };
}

export function receipt(scope, row) {
  if (!row) return;
  const ticket = link(scope, row.issue_key);
  if (row.phase === 'created' && ticket.url) return { state: 'created', ...ticket };
  if (['pending', 'sending', 'created'].includes(row.phase)) {
    // Only a lock rebuilt from local comparison digests lacks a preview
    // fingerprint. Its first response may be lost, so derive this on every read.
    const recovered = row.phase === 'pending' && row.fingerprint === '';
    return { state: 'pending', at: row.started * 1000, ...ticket, ...(recovered && { recovered }) };
  }
  if (row.phase === 'rejected') return { state: 'rejected', message: 'Backlog 拒绝了创建请求，请检查字段和写入权限后重新预览。' };
}

export const find = (db, root) => db.prepare('SELECT * FROM submissions WHERE root=?').bind(root).first();

export function cleanup(db) {
  return [
    db.prepare(`DELETE FROM submissions WHERE root IN
      (SELECT root FROM submissions WHERE cleanup<=unixepoch() ORDER BY cleanup LIMIT 64)`),
    db.prepare(`DELETE FROM submission_not_created WHERE (root,token) IN
      (SELECT root,token FROM submission_not_created WHERE cleanup<=unixepoch() ORDER BY cleanup LIMIT 64)`),
  ];
}

export const sweepSubmissions = db => db.batch(cleanup(db));


export async function claimSend(db, scope, root, token, row) {
  // Only this transition can issue a POST. Never expire an ambiguous attempt
  // into a retryable preview, including if the isolate dies before a response.
  return db.prepare(`UPDATE submissions SET phase='sending', started=unixepoch(),
      expires=NULL,cleanup=NULL,files=NULL,uploads=NULL,session=NULL
    WHERE root=? AND token=? AND session=? AND phase='preview' AND expires>unixepoch()
      AND confirmed=1 AND fingerprint=? AND uploads=? AND ${authorized} RETURNING started`)
    .bind(root, token, scope.session, row.fingerprint, row.uploads, ...auth(scope)).first();
}

export async function saveOutcome(db, root, token, phase, key) {
  return db.prepare(`UPDATE submissions SET phase=?,issue_key=?,session=NULL,cleanup=?
    WHERE root=? AND token=? AND phase='sending' RETURNING phase,issue_key,started`)
    .bind(phase, key ?? null, phase === 'pending' ? null : now() + day, root, token).first();
}
