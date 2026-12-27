import { digest, open, receiptLifetime, receiptType, seal } from './cookies.js';
import { lookupIssue, searchIssues } from './backlog-submit.js';
import { auth, authorized, check, day, checkPreview, fileList, find, hash, link, now, only,
  receipt, uuid } from './submission-store.js';

const retryCheck = '核对请求已过期或提交记录已变化，请重新核对。';
const manualTarget = row => ['cancelled', 'rejected'].includes(row.phase) ||
  (row.phase === 'preview' && row.confirmed !== 1);

// The server controls both ends of the validity window. Never persist a
// grant in IndexedDB or reuse it for another session, draft or operation.
function issueGrant(env, scope, root, token, claims) {
  return seal(env, receiptType, { ...claims, root, token, session: scope.session }, now() + receiptLifetime);
}

async function readGrant(env, scope, root, token, value, purpose) {
  check(typeof value === 'string', retryCheck, 'RECOVERY_EXPIRED');
  const grant = await open(env, receiptType, value);
  check(grant?.purpose === purpose && grant.root === root && grant.token === token &&
    grant.session === scope.session, retryCheck, 'RECOVERY_EXPIRED');
  return grant;
}

async function inspect({ env, scope, root }, body) {
  // Read-only discovery for orphaned claims and old, tokenless observers.
  // A rejection keeps its start time through acknowledgement. A swept
  // proof has no timestamp and cannot be attributed to a tokenless tab.
  only(body, ['rootId', 'inspect', 'at']);
  check(body.inspect === true && (body.at === undefined || Number.isSafeInteger(body.at)));
  const row = await find(env.DB, root);
  const result = receipt(scope, row);
  if (result?.state === 'created') return result;
  if (result?.state === 'pending') return { ...result, token: row.token };
  if (['rejected', 'cancelled'].includes(row?.phase) && row.started > 0 && row.started * 1000 === body.at) {
    return { state: 'rejected', token: row.token };
  }
  return { state: 'idle' };
}

async function acknowledge({ env, scope, root }, body) {
  only(body, ['rootId', 'token', 'acknowledge']);
  check(body.acknowledge === true && uuid(body.token));
  // Only after a durable local release may a definitive negative result
  // expire. Keep a grace period for another tab's in-flight recovery: a
  // missing proof would otherwise reconstruct a permanent pending claim.
  const db = env.DB;
  const results = await db.batch([
    db.prepare(`UPDATE submissions SET phase='cancelled',confirmed=0,session=NULL,uploads=NULL,files=NULL,cleanup=?
      WHERE root=? AND token=? AND phase IN ('preview','cancelled','rejected')
        AND (phase<>'cancelled' OR confirmed IS NOT 0) AND ${authorized}`)
      .bind(now() + day, root, body.token, ...auth(scope)),
    db.prepare(`UPDATE submission_not_created SET acknowledged=1,cleanup=?
      WHERE root=? AND token=? AND acknowledged=0 AND ${authorized}`)
      .bind(now() + day, root, body.token, ...auth(scope)),
    db.prepare(`SELECT 1 WHERE ${authorized}
      AND NOT EXISTS (SELECT 1 FROM submissions WHERE root=? AND token=? AND phase<>'cancelled')`)
      .bind(...auth(scope), root, body.token),
  ]);
  checkPreview(results.at(-1).results.length);
  return { state: 'acknowledged' };
}

async function release({ env, scope, root }, body) {
  only(body, ['rootId', 'token', 'release', 'abandon', 'preparationOnly']);
  check(body.release === true && uuid(body.token) && (body.abandon === undefined || body.abandon === true));
  check(body.preparationOnly === undefined || (body.preparationOnly === true && body.abandon === true));
  const db = env.DB;
  // Older releases are session-bound. Like receipt abandonment below,
  // a durable cancellation may be resumed by this owner after re-login.
  const abandon = body.abandon === true;
  // Cancellation can win before a delayed reserve reaches this worker.
  // Invalidate the token in the same statement so it cannot be revived.
  const cancel = db.prepare(`UPDATE submissions SET confirmed=0,
      phase='cancelled',uploads=NULL,files=NULL,session=NULL
    WHERE root=? AND token=? AND (session=? OR ?=1) AND phase='preview'
      AND confirmed IS NOT NULL AND ${authorized} RETURNING 1`)
    .bind(root, body.token, scope.session, Number(abandon), ...auth(scope));
  if (!abandon) checkPreview(await cancel.first());
  else {
    // A replacement or sweep can retire the exact unsent attempt while
    // offline. Never release a send, a rejection or a replacement token.
    const results = await db.batch([
      cancel,
      db.prepare(`DELETE FROM submission_not_created WHERE root=? AND token=? AND rejected=0 AND ${authorized}
        RETURNING 1`)
        .bind(root, body.token, ...auth(scope)),
      db.prepare(`SELECT EXISTS(SELECT 1 FROM submissions WHERE root=? AND token=? AND phase='cancelled') AS cancelled
        WHERE ${authorized}
        AND NOT EXISTS (SELECT 1 FROM submissions WHERE root=? AND token=? AND phase<>'cancelled')
        AND NOT EXISTS (SELECT 1 FROM submission_not_created WHERE root=? AND token=?)`)
        .bind(root, body.token, ...auth(scope), root, body.token, root, body.token),
    ]);
    const proof = results.at(-1).results[0];
    checkPreview(proof);
    // A v4 cancellation marker can actually be a completed send. Only
    // clients with the fenced preparation transaction can retry a release
    // after both the preview and all evidence have disappeared.
    check(body.preparationOnly || proof.cancelled || results[1].results.length,
      '旧版提交记录无法确认，请刷新页面后核对，勿重复创建。');
  }
  return { state: 'released' };
}

async function reserve({ env, scope, root }, body) {
  only(body, ['rootId', 'token', 'reserve']);
  check(body.reserve === true && uuid(body.token));
  // This flag can only retain evidence of non-creation. Only create()
  // can claim the send, after the browser has also stored its receipt.
  const reserved = await env.DB.prepare(`UPDATE submissions SET confirmed=1
    WHERE root=? AND token=? AND session=? AND phase='preview' AND expires>unixepoch()
      AND confirmed IS NOT NULL AND ${authorized} RETURNING 1`)
    .bind(root, body.token, scope.session, ...auth(scope)).first();
  checkPreview(reserved);
  return { state: 'reserved' };
}

// Keep the old wire format. Each command validates its own exact field set.
export async function status(context, body) {
  if (body.inspect !== undefined) return inspect(context, body);
  if (body.acknowledge !== undefined) return acknowledge(context, body);
  if (body.release !== undefined) return release(context, body);
  if (body.reserve !== undefined) return reserve(context, body);
  const { env, scope, root } = context;
  only(body, ['rootId', 'token', 'abandon', 'recovery', 'checkedAt', 'restore']);
  const { recovery, restore } = body;
  // Legacy checkedAt is accepted for reads only. A client timestamp never
  // authorizes reconstruction of a missing receipt.
  if (body.checkedAt !== undefined) check(restore === undefined && recovery && Number.isSafeInteger(body.checkedAt));
  if (restore !== undefined) check(recovery && (restore === true || typeof restore === 'string'));
  const checked = body.checkedAt !== undefined || restore !== undefined;
  if (recovery !== undefined) {
    check(body.abandon === true && Number.isSafeInteger(recovery?.at) && recovery.at >= 0);
    check((checked && recovery.checks === null) || (recovery.at > 0 &&
      Array.isArray(recovery.checks) && recovery.checks.length === 3 &&
      recovery.checks.every(value => typeof value === 'string' && /^[\w-]{43}$/.test(value))));
    only(recovery, ['at', 'checks']);
  }
  if (body.abandon !== undefined) return recover(context, body);
  const row = await find(env.DB, root);
  const result = receipt(scope, row);
  if (result) return result;
  if (row?.phase === 'preview' && row.token === body.token && row.session === scope.session && row.expires > now()) {
    return { state: 'preview', uploaded: JSON.parse(row.uploads).length };
  }
  return { state: 'idle' };
}

async function recover({ env, scope, owner, root }, body) {
  const { recovery, restore } = body;
  const checked = body.checkedAt !== undefined || restore !== undefined;
  const { token } = body;
  check(body.abandon === true && uuid(token));
  const db = env.DB;
  // Cancellation, optional recovery and both reads must see the same
  // claim. Never cancel a replacement or unlock an ambiguous send.
  const commands = [
    db.prepare(`UPDATE submissions SET phase='cancelled',uploads=NULL,files=NULL,session=NULL
      WHERE root=? AND token=? AND phase IN ('preview','uploading')`).bind(root, token),
  ];
  if (typeof restore === 'string') {
    const grant = await readGrant(env, scope, root, token, restore, 'restore');
    check(grant.at === recovery.at && JSON.stringify(grant.checks) === JSON.stringify(recovery.checks), retryCheck, 'RECOVERY_EXPIRED');
    // Client digests can only restore a pending lock. A retired token
    // already has a definitive outcome even after the 24-hour sweep.
    commands.push(db.prepare(`INSERT INTO submissions
      (root,owner,token,phase,fingerprint,checks,started)
      SELECT ?,?,?,'pending','',?,? WHERE ${authorized}
        AND NOT EXISTS (SELECT 1 FROM submission_not_created WHERE root=? AND token=?)
      ON CONFLICT DO NOTHING`)
      .bind(root, owner, token, JSON.stringify(recovery.checks ?? [null, null, null]), Math.floor(recovery.at / 1000),
        ...auth(scope), root, token));
  }
  commands.push(
    db.prepare('SELECT phase,token,issue_key,started,fingerprint,confirmed FROM submissions WHERE root=?').bind(root),
    db.prepare('SELECT rejected FROM submission_not_created WHERE root=? AND token=?').bind(root, token),
  );
  const results = await db.batch(commands);
  const row = results.at(-2).results[0], retired = results.at(-1).results[0];
  const result = receipt(scope, row);
  if (result?.state === 'pending' && checked) check(row.token === token, '提交记录已变化，请刷新后重新核对。');
  if (result && result.state !== 'rejected') return result;
  if (retired?.rejected || (row?.phase === 'rejected' && row.token === token)) {
    return receipt(scope, { phase: 'rejected' });
  }
  if (!retired && !row && restore === true) {
    return { state: 'verify', grant: await issueGrant(env, scope, root, token, { purpose: 'restore', ...recovery }) };
  }
  if (!retired && !row && recovery) check(false, '核对请求已过期，请刷新页面后重新核对。');
  if (!retired && restore && row && row.token !== token && manualTarget(row) &&
      (recovery.checks === null || row.confirmed === 0 || row.phase !== 'preview')) {
    // Never compare against or cancel the newer submission. Keep
    // that preview intact until the user explicitly confirms an issue.
    const manual = await issueGrant(env, scope, root, token,
      { purpose: 'manual', replacement: row.token, at: recovery.at, checks: recovery.checks });
    return { state: 'pending', recovered: true, at: recovery.at, manual };
  }
  check(retired || (row?.phase === 'cancelled' && row.token === token),
    '无法确认这次提交是否已发送。请保留本地记录并在 Backlog 核对。');
  return { state: 'idle' };
}

export async function reconcile({ env, user, project, scope, root }, body, row) {
  check(uuid(body.token) && row, retryCheck, 'RECOVERY_EXPIRED');
  if (row.phase === 'created' && row.token === body.token) return receipt(scope, row);
  let manual;
  if (body.manual !== undefined) {
    manual = await readGrant(env, scope, root, body.token, body.manual, 'manual');
    check(manual.replacement === row.token && manualTarget(row), retryCheck, 'RECOVERY_EXPIRED');
  } else {
    check(body.token === row.token, retryCheck, 'RECOVERY_EXPIRED');
    check(row.phase === 'pending' || (row.phase === 'sending' && now() >= row.started + 90),
      '提交仍在处理或没有待核对记录，请稍后再检查。');
  }
  if (Object.hasOwn(body, 'keyword')) {
    only(body, ['rootId', 'token', 'keyword', 'manual']);
    const issues = await searchIssues(env, user, project, body.keyword);
    return { state: 'results', issues: issues.map(issue => ({ ...issue, ...link(scope, issue.key) })) };
  }
  only(body, ['rootId', 'token', 'key', 'proof', 'confirm', 'manual']);
  const detail = await lookupIssue(env, user, project, body.key);
  const { creatorId, ...issue } = detail;
  const ticket = link(scope, issue.key);
  check(ticket.url, '请核对工单所属项目。');
  const [summary, description, attachments] = manual ? manual.checks ?? [] : JSON.parse(row.checks);
  const started = manual ? manual.at : row.started * 1000;
  const matches = {
    summary: summary == null ? null : summary === await digest(issue.summary),
    description: description == null ? null : description === await digest(issue.description),
    attachments: attachments == null ? null : attachments === await fileList(issue.attachments),
    creator: creatorId === scope.userId,
    time: started ? Math.abs(Date.parse(issue.created) - started) <= 10 * 60 * 1000 : null,
  };
  // The browser never chooses which receipt to update via a Backlog numeric ID.
  // Repeat the read at confirmation and require a new decision if it changed.
  const proof = await hash([root, row.token, body.token, scope.session, body.manual ?? null, detail]);
  if (body.confirm !== true || proof !== body.proof) {
    return { state: 'candidate', issue: { ...issue, ...ticket }, matches, proof };
  }
  check(matches.creator, '只能关联本人创建的工单。');
  // Recheck the exact replacement in the write. A reservation or another
  // preview arriving during lookup must invalidate the manual association.
  const update = manual ? env.DB.prepare(`UPDATE submissions SET phase='created',issue_key=?,session=NULL,cleanup=?,
      token=?,started=?,fingerprint='',checks='[null,null,null]',expires=NULL,files=NULL,uploads=NULL
    WHERE root=? AND token=? AND (phase IN ('cancelled','rejected') OR (phase='preview' AND confirmed IS NOT 1))
      AND unixepoch()<? AND ${authorized} RETURNING phase,issue_key,started`)
    .bind(ticket.key, now() + day, body.token, Math.floor(manual.at / 1000), root, row.token, manual.exp, ...auth(scope))
    : env.DB.prepare(`UPDATE submissions SET phase='created',issue_key=?,session=NULL,cleanup=?
    WHERE root=? AND token=? AND phase IN ('pending','sending') AND ${authorized}
    RETURNING phase,issue_key,started`).bind(ticket.key, now() + day, root, row.token, ...auth(scope));
  const saved = await update.first();
  check(saved, '提交状态已改变，请刷新核对结果。', 'RECEIPT_CHANGED');
  return receipt(scope, saved);
}
