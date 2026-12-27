import { aiLimits } from '../ai-limits.js';
import { workbenchGrant } from './access.js';

// D1 serializes each batch. Pending work stays in the browser, never in a queue payload.
export const concurrency = 5;
const waitSeconds = 35;
const day = 86400;
const seconds = () => Math.floor(Date.now() / 1000);

function validate(job, action) {
  if (typeof job !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(job)
    || !['analyze', 'generate'].includes(action)) throw Object.assign(new Error(), { status: 400 });
}

function match({ actor, session, project }, job, action) {
  validate(job, action);
  return [job, actor, session, project, action];
}
const mine = 'job = ? AND actor = ? AND session = ? AND project = ? AND action = ?';

export async function reserve(db, scope, job, action, { investigation } = {}) {
  const args = match(scope, job, action);
  const t = seconds();
  // Recheck the round in the reservation transaction: a late poll must not
  // leave a waiting slot behind after the investigation was cancelled.
  const guard = investigation ? `WHERE EXISTS (SELECT 1 FROM investigations
    WHERE id=? AND actor=? AND project=? AND version=? AND expires>unixepoch()
      AND (status IN ('ready','unknown') OR (status='running' AND lease_until<=unixepoch())))` : 'WHERE 1';
  const result = await db.batch([
    db.prepare("UPDATE ai_jobs SET phase='done', expires=? WHERE phase!='done' AND expires<=?").bind(t + day, t),
    // A disconnected investigation may need to rejoin at the tail with its
    // server-derived round ID. Never reopen a slot sent to the provider.
    db.prepare(`DELETE FROM ai_jobs WHERE seq IN (
        SELECT seq FROM ai_jobs WHERE phase='done' AND expires<=? LIMIT 64
      )${investigation ? " OR (" + mine + " AND phase='done' AND started_day IS NULL AND stopped=0)" : ''}`)
      .bind(t, ...(investigation ? args : [])),
    db.prepare(`INSERT OR IGNORE INTO ai_jobs(job,actor,session,project,action,phase,expires,investigation_id)
      SELECT ?,?,?,?,?,'waiting',?,? ${guard}
      ON CONFLICT(job) DO UPDATE SET expires=excluded.expires, investigation_id=excluded.investigation_id
      WHERE ai_jobs.phase='waiting' AND ai_jobs.actor=excluded.actor AND ai_jobs.session=excluded.session
        AND (ai_jobs.investigation_id IS NULL OR ai_jobs.investigation_id=excluded.investigation_id)
        AND ai_jobs.project=excluded.project AND ai_jobs.action=excluded.action`)
      .bind(...args, t + waitSeconds, investigation?.id ?? null,
        ...(investigation ? [investigation.id, scope.actor, scope.project, investigation.version] : [])),
    db.prepare(`SELECT (SELECT count(*) FROM ai_jobs WHERE phase!='done' AND seq<=q.seq) AS position
       FROM ai_jobs AS q WHERE ` + mine + " AND phase='waiting'").bind(...args),
  ]);
  const row = result.at(-1).results[0];
  if (!row) return null;
  return { ready: row.position <= concurrency, position: Math.max(0, row.position - concurrency) };
}

// Keep running calls in the global FIFO until execute() finishes or the lease
// expires. Only a confirmed stop releases the per-account reservation early.
const stop = `stopped=1, phase=CASE WHEN phase='waiting' THEN 'done' ELSE phase END,
  expires=CASE WHEN phase='waiting' THEN ? ELSE expires END`;

export async function cancel(db, scope, job, action) {
  const args = match(scope, job, action), expiry = seconds() + day;
  // Cancellation may arrive before the browser's first reservation. Retain a
  // terminal job ID so that an out-of-order queue request cannot reclaim it.
  await db.prepare(`INSERT INTO ai_jobs(job,actor,session,project,action,phase,expires,stopped)
    VALUES(?,?,?,?,?,'done',?,1)
    ON CONFLICT(job) DO UPDATE SET ${stop}
    WHERE ${mine} AND investigation_id IS NULL AND phase!='done' AND stopped=0`)
    .bind(...args, expiry, expiry, ...args).run();
}

export async function cancelInvestigation(db, scope, id) {
  // A resume may use a new login or request ID. Match the authorized run,
  // never the account alone or a reconstructed reservation for the old step.
  await db.prepare(`UPDATE ai_jobs SET ${stop}
    WHERE actor=? AND project=? AND investigation_id=? AND phase!='done' AND stopped=0`)
    .bind(seconds() + day, scope.actor, scope.project, id).run();
}

export async function cancelWaiting(db, scope, job, action) {
  await db.prepare("UPDATE ai_jobs SET phase='done', expires=? WHERE " + mine + " AND phase='waiting'")
    .bind(seconds() + day, ...match(scope, job, action)).run();
}

export async function execute(db, scope, job, action, fn, limit = 0, guards = [], afterCall) {
  const args = match(scope, job, action);
  const t = seconds();
  // D1 checks the limit and counts the transition atomically (migration 0007).
  // RETURNING identifies the claim independently of rows changed by the trigger.
  const claim = await db.prepare(`UPDATE ai_jobs SET phase='running', expires=?, started_day=date('now') WHERE ` + mine + `
      AND phase='waiting' AND expires>? AND seq IN (
        SELECT seq FROM ai_jobs WHERE phase!='done' AND expires>? ORDER BY seq LIMIT ?
      ) AND EXISTS (SELECT 1 FROM oauth_sessions WHERE session_hash = ai_jobs.session AND expires_at > unixepoch())
      AND EXISTS (
        SELECT 1 ${workbenchGrant}
          AND p.id=ai_jobs.project AND p.backlog_project_id=? AND p.project_key=?
      ) AND (?=0 OR coalesce((SELECT started FROM ai_daily WHERE day=date('now')),0) < ?)
      ${guards.map(guard => guard.sql).join(' ')}
      RETURNING 1 AS claimed`)
    .bind(t + aiLimits[action].leaseSeconds, ...args, t, t, concurrency,
      scope.environment, scope.site, scope.origin, String(scope.userId), scope.userId, scope.remoteId,
      scope.projectKey, limit, limit, ...guards.flatMap(guard => guard.args)).first();
  if (!claim) throw Object.assign(new Error(), { status: 429 });
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    const finish = db.prepare("UPDATE ai_jobs SET phase='done', expires=?, succeeded=? WHERE " + mine + " AND phase='running'")
      .bind(seconds() + day, Number(ok), ...args);
    // The read shares a round trip with finalization. Validate after commit so
    // a revoked grant cannot undo accounting for a completed provider call.
    if (ok && afterCall) {
      const [, result] = await db.batch([finish, afterCall.statement]);
      afterCall.verify(result);
    } else await finish.run();
  }
}
