import { digest } from './cookies.js';
import { prepareSubmission, uploadAttachment, createIssue } from './backlog-submit.js';
import { auth, authorized, check, claimSend, cleanup, day, checkPreview, fileList, find, hash, link, now, only,
  receipt, saveOutcome, uuid } from './submission-store.js';
import { status, reconcile } from './submission-recovery.js';
export { sweepSubmissions } from './submission-store.js';

const fileHash = ({ name, type, size, digest }) => hash([name, type, size, digest]);
const changed = '提交内容、附件或项目配置已变化，请重新预览。';

async function preview({ env, user, project, scope, owner, root }, body) {
  only(body, ['rootId', 'input', 'reserveBeforeCreate']);
  check(body.reserveBeforeCreate === undefined || body.reserveBeforeCreate === true);
  const content = await prepareSubmission(env, user, project, body.input);
  const token = crypto.randomUUID();
  const files = await Promise.all(content.attachments.map(fileHash));
  const checks = await Promise.all([digest(content.summary), digest(content.description), fileList(content.attachments)]);
  const expires = now() + 600;
  // Replacing a preview atomically invalidates its upload handles. A different
  // tab that has already claimed this root always wins over a new preview.
  const db = env.DB;
  const results = await db.batch([
    ...cleanup(db),
    db.prepare(`INSERT INTO submissions(root,owner,token,session,phase,fingerprint,checks,files,uploads,expires,cleanup,confirmed)
      VALUES(?,?,?,?,'preview',?,?,?,'[]',?,?,?)
      ON CONFLICT(root) DO UPDATE SET token=excluded.token,session=excluded.session,
        phase='preview',fingerprint=excluded.fingerprint,checks=excluded.checks,files=excluded.files,uploads='[]',
        expires=excluded.expires,cleanup=excluded.cleanup,confirmed=excluded.confirmed,issue_key=NULL,started=NULL
      WHERE submissions.phase IN ('preview','uploading','cancelled','rejected')`)
      .bind(root, owner, token, scope.session, await hash(content), JSON.stringify(checks), JSON.stringify(files),
        expires, expires + day, body.reserveBeforeCreate ? 0 : null),
    db.prepare('SELECT phase,issue_key,started,fingerprint FROM submissions WHERE root=?').bind(root),
  ]);
  return receipt(scope, results.at(-1).results[0]) ?? { state: 'preview', content, token, expires: expires * 1000, uploaded: 0 };
}

function imageType(bytes) {
  const match = (...sig) => sig.every((byte, i) => bytes[i] === byte);
  if (match(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
  if (match(255, 216, 255)) return 'image/jpeg';
  if (match(82, 73, 70, 70) && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
}

async function upload({ env, user, scope, owner }, bytes, headers) {
  const token = headers.get('X-Ticket-Preview');
  const index = headers.get('X-Ticket-Index');
  check(uuid(token) && /^[0-4]$/.test(index));
  const db = env.DB;
  const row = await db.prepare(`SELECT files,uploads FROM submissions
    WHERE token=? AND owner=? AND session=? AND phase='preview' AND expires>unixepoch()`)
    .bind(token, owner, scope.session).first();
  checkPreview(row);
  const uploaded = JSON.parse(row.uploads);
  const type = imageType(bytes);
  let name;
  try { name = decodeURIComponent(headers.get('X-Ticket-Filename')); } catch { check(false); }
  check(type && name, '原图的内容与格式不符，请检查截图。');
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const file = { name, type, size: bytes.byteLength, digest: Array.from(sum, b => b.toString(16).padStart(2, '0')).join('') };
  check(await fileHash(file) === JSON.parse(row.files)[index], changed, 'PREVIEW_CHANGED');
  if (Number(index) < uploaded.length) return { state: 'preview', uploaded: uploaded.length };
  check(Number(index) === uploaded.length, '请按预览顺序上传原图。');
  const locked = await db.prepare(`UPDATE submissions SET phase='uploading'
    WHERE token=? AND session=? AND phase='preview' AND expires>unixepoch() AND uploads=? AND ${authorized}
    RETURNING 1`).bind(token, scope.session, row.uploads, ...auth(scope)).first();
  checkPreview(locked);
  try {
    const id = await uploadAttachment(env, user, file, bytes);
    check(Number.isSafeInteger(id) && id > 0 && !uploaded.includes(id), 'Backlog 返回了无效附件，请重新预览。');
    uploaded.push(id);
    const saved = await db.prepare(`UPDATE submissions SET phase='preview', uploads=?
      WHERE token=? AND phase='uploading' AND expires>unixepoch() RETURNING 1`).bind(JSON.stringify(uploaded), token).first();
    checkPreview(saved);
    return { state: 'preview', uploaded: uploaded.length };
  } catch (error) {
    await db.prepare("UPDATE submissions SET phase='preview' WHERE token=? AND phase='uploading'").bind(token).run();
    throw error;
  }
}

async function create({ env, user, project, scope, root }, body) {
  only(body, ['rootId', 'token', 'input', 'confirm']);
  check(uuid(body.token) && body.confirm === true, '请在预览中明确确认创建。');
  // Legacy tabs can send create without reserve, even after replacement.
  // Pin just this attempt before a lost error response could strand it.
  const db = env.DB;
  const results = await db.batch([
    db.prepare(`UPDATE submissions SET confirmed=1 WHERE root=? AND token=? AND session=?
      AND confirmed IS NULL AND phase='preview'`).bind(root, body.token, scope.session),
    db.prepare(`UPDATE submission_not_created SET cleanup=NULL
      WHERE root=? AND token=? AND cleanup IS NOT NULL AND acknowledged=0`)
      .bind(root, body.token),
    db.prepare('SELECT * FROM submissions WHERE root=?').bind(root),
  ]);
  const row = results.at(-1).results[0];
  checkPreview(row?.token === body.token);
  const previous = receipt(scope, row);
  if (previous) return previous;
  checkPreview(row.session === scope.session && row.phase === 'preview' && row.expires > now() && row.confirmed !== 0);
  const content = await prepareSubmission(env, user, project, body.input);
  check(await hash(content) === row.fingerprint, changed, 'PREVIEW_CHANGED');
  const uploads = JSON.parse(row.uploads);
  check(uploads.length === content.attachments.length, '请先完成原图上传。');

  const claim = await claimSend(db, scope, root, body.token, row);
  if (!claim) {
    const result = receipt(scope, await find(db, root));
    if (result) return result;
    checkPreview(false);
  }
  let result;
  try {
    result = await createIssue(env, user, project, content, uploads);
  } catch {
    result = { state: 'pending' };
  }
  const ticket = link(scope, result?.key);
  const phase = result?.state === 'created' && ticket.url ? 'created'
    : result?.state === 'rejected' ? 'rejected' : 'pending';
  try {
    const saved = await saveOutcome(db, root, body.token, phase, ticket.key);
    if (saved) return receipt(scope, saved);
  } catch { /* The reservation is durable even if the receipt could not be saved. */ }
  return { state: 'pending', at: claim.started * 1000, ...ticket };
}

export async function submission(env, user, project, scope, operation, body, headers) {
  const owner = await hash([scope.actor, scope.origin, scope.project, scope.projectKey, scope.remoteId]);
  const context = { env, user, project, scope, owner };
  if (operation === 'upload') return upload(context, body, headers);
  check(uuid(body.rootId));
  context.root = await hash([owner, body.rootId]);
  if (operation === 'preview') return preview(context, body);
  if (operation === 'status') return status(context, body);
  if (operation === 'create') return create(context, body);
  if (operation === 'reconcile') return reconcile(context, body, await find(env.DB, context.root));
  check(false);
}
