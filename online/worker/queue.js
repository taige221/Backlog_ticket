import { aiLimits } from '../ai-limits.js';

// D1 serializes each batch. Pending work stays in the browser, never in a queue payload.
const concurrency = 3;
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

export async function reserve(db, scope, job, action) {
  const args = match(scope, job, action);
  const t = seconds();
  const result = await db.batch([
    db.prepare("UPDATE ai_jobs SET phase='done', expires=? WHERE phase!='done' AND expires<=?").bind(t + day, t),
    db.prepare("DELETE FROM ai_jobs WHERE seq IN (SELECT seq FROM ai_jobs WHERE phase='done' AND expires<=? LIMIT 64)").bind(t),
    db.prepare(`INSERT OR IGNORE INTO ai_jobs(job,actor,session,project,action,phase,expires)
      VALUES(?,?,?,?,?,'waiting',?)
      ON CONFLICT(job) DO UPDATE SET expires=excluded.expires
      WHERE ai_jobs.phase='waiting' AND ai_jobs.actor=excluded.actor AND ai_jobs.session=excluded.session
        AND ai_jobs.project=excluded.project AND ai_jobs.action=excluded.action`).bind(...args, t + waitSeconds),
    db.prepare(`SELECT (SELECT count(*) FROM ai_jobs WHERE phase!='done' AND seq<=q.seq) AS position
       FROM ai_jobs AS q WHERE ` + mine + " AND phase='waiting'").bind(...args),
  ]);
  const row = result.at(-1).results[0];
  if (!row) return null;
  return { ready: row.position <= concurrency, position: Math.max(0, row.position - concurrency) };
}

export async function cancel(db, scope, job, action) {
  const args = match(scope, job, action);
  // Never release an already executing provider call just because its client disconnected.
  await db.prepare("UPDATE ai_jobs SET phase='done', expires=? WHERE " + mine + " AND phase='waiting'")
    .bind(seconds() + day, ...args).run();
}

export async function execute(db, scope, job, action, fn, limit = 0) {
  const args = match(scope, job, action);
  const t = seconds();
  // D1 checks the limit and counts the transition atomically (migration 0007).
  // RETURNING identifies the claim independently of rows changed by the trigger.
  const claim = await db.prepare(`UPDATE ai_jobs SET phase='running', expires=?, started_day=date('now') WHERE ` + mine + `
      AND phase='waiting' AND expires>? AND seq IN (
        SELECT seq FROM ai_jobs WHERE phase!='done' AND expires>? ORDER BY seq LIMIT ?
      ) AND EXISTS (SELECT 1 FROM oauth_sessions WHERE session_hash = ai_jobs.session AND expires_at > unixepoch())
      AND EXISTS (
        SELECT 1 FROM grants g JOIN projects p ON p.id=g.project_id AND g.issuer=p.site
        WHERE g.project_id=ai_jobs.project AND g.environment=? AND g.issuer=? AND g.audience=?
          AND g.subject=? AND g.backlog_user_id=? AND typeof(g.backlog_user_id)='integer'
          AND g.enabled=1 AND p.enabled=1 AND p.backlog_project_id=? AND p.project_key=?
      ) AND (?=0 OR coalesce((SELECT started FROM ai_daily WHERE day=date('now')),0) < ?)
      RETURNING 1 AS claimed`)
    .bind(t + aiLimits[action].leaseSeconds, ...args, t, t, concurrency,
      scope.environment, scope.site, scope.origin, String(scope.userId), scope.userId, scope.remoteId,
      scope.projectKey, limit, limit).first();
  if (!claim) throw Object.assign(new Error(), { status: 429 });
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    await db.prepare("UPDATE ai_jobs SET phase='done', expires=?, succeeded=? WHERE " + mine + " AND phase='running'")
      .bind(seconds() + day, Number(ok), ...args).run();
  }
}
