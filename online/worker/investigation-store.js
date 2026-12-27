import { aiLimits } from '../ai-limits.js';

// Callers must authenticate on every operation. Neither a run ID nor the
// stable account partition is a credential. Do not serialize a run to the UI.
const owner = 'id=? AND actor=? AND project=?';
const active = "status IN ('ready','running','unknown')";
const header = 'id,input_hash AS hash,version,status,created,expires,request_id AS requestId';
const renew = 'min(created+7200,unixepoch()+1800)';
const expire = "status='expired',data=NULL,lease=NULL,lease_until=NULL,version=version+1";
const leaseKey = Symbol('lease');
const contextKey = Symbol('checkpoint context');
const maxBytes = 1_800_000;
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);

function fail(status) {
  throw Object.assign(new Error('Investigation checkpoint rejected'), { status });
}

function key({ actor, project }, id) {
  if (!uuid(id) || !actor || !project) fail(400);
  return [id, actor, project];
}

function encode(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400);
  const json = JSON.stringify(data);
  // Leave room for the remaining columns and for D1's row encoding.
  if (json.length > maxBytes / 3 && new TextEncoder().encode(json).length > maxBytes) fail(413);
  return json;
}

export async function createRun(db, scope, { id, hash, data }) {
  if (!hash || typeof hash !== 'string' || hash.length > 256) fail(400);
  const args = key(scope, id);
  const [, inserted] = await db.batch([
    db.prepare(`UPDATE investigations SET ${expire} WHERE actor=? AND ${active} AND expires<=unixepoch()`)
      .bind(scope.actor),
    db.prepare(`INSERT INTO investigations (id,actor,project,input_hash,data,status,created,expires)
      VALUES (?,?,?,?,?,'ready',unixepoch(),unixepoch()+1800)
      ON CONFLICT DO NOTHING RETURNING ${header}`).bind(...args, hash, encode(data)),
  ]);
  if (inserted.results.length) return { ...inserted.results[0], data };
  const existing = await readRun(db, scope, id);
  if (!existing) fail(429);
  if (existing.hash !== hash && !(existing.status === 'cancelled' && existing.hash === '')) fail(409);
  return existing;
}

// An abort can overtake an in-flight start. A content-free marker makes
// either arrival order terminal without allowing one user to cancel another.
export async function cancelBeforeStart(db, scope, id) {
  const row = await db.prepare(`INSERT INTO investigations
    (id,actor,project,input_hash,status,created,expires)
    VALUES (?,?,?,'','cancelled',unixepoch(),unixepoch())
    ON CONFLICT DO NOTHING RETURNING ${header}`).bind(...key(scope, id)).first();
  return row ? { ...row, data: null } : readRun(db, scope, id);
}

// This predicate is checked in the very same statement as the AI quota claim.
export function executionGuard(run) {
  if (!run?.[leaseKey]) fail(400);
  return {
    sql: `AND EXISTS (SELECT 1 FROM investigations i WHERE i.id=? AND i.actor=ai_jobs.actor
      AND i.project=ai_jobs.project AND i.version=? AND i.lease=? AND i.status='running'
      AND i.lease_until>unixepoch() AND i.expires>unixepoch())`,
    args: [run.id, run.version, run[leaseKey]],
  };
}

// Polls and duplicate starts need the receipt and authorization token only.
// A tool step appends to history, but only a model call consumes old messages
// and the original user input. Keep those fields inside D1 between calls.
const summary = "json_remove(data,'$.state','$.pending','$.allowed')";
const stepData = `CASE
  WHEN status='running' AND lease_until>unixepoch() THEN ${summary}
  WHEN json_array_length(data,'$.state.calls')>0 THEN json_remove(data,'$.state.input','$.state.history')
  ELSE data END`;
const viewData = `CASE WHEN status='running' AND model=1 AND lease_until<=unixepoch()
  THEN data ELSE ${summary} END`;

export async function readRun(db, scope, id, op) {
  const args = key(scope, id);
  const projection = op === 'step' ? stepData : op ? viewData : 'data';
  const row = await db.prepare(`SELECT ${header},
      CASE WHEN expires>unixepoch() THEN ${projection} END AS data,
      CASE WHEN status='running' AND lease_until<=unixepoch()
        THEN CASE WHEN model=1 THEN 'unknown' ELSE 'ready' END ELSE status END AS effective
    FROM investigations WHERE ${owner}`).bind(...args).first();
  if (!row) return null;
  const { effective, data, ...info } = row;
  if (data !== null) {
    const progress = JSON.parse(data);
    // A lost Worker cannot tell whether the provider already billed this
    // attempt. Count it conservatively once when resuming the old checkpoint.
    if (effective === 'unknown' && info.status === 'running' && progress.state?.usage && progress.usage) {
      progress.usage.rounds = ++progress.state.usage.rounds;
    }
    const run = { ...info, status: effective, data: progress };
    if (op === 'step' && (progress.state?.calls?.length || Array.isArray(progress.state?.history))) {
      const state = progress.state;
      if (state.calls?.length) state.history = [];
      run[contextKey] = { state, offset: state.history.length };
    } else if (op) run[contextKey] = 'summary';
    return run;
  }
  if (['expired','cancelled','acked'].includes(info.status)) return { ...info, data: null };
  const cleared = await db.prepare(`UPDATE investigations SET ${expire}
    WHERE ${owner} AND expires<=unixepoch() AND data IS NOT NULL RETURNING ${header}`).bind(...args).first();
  return cleared ? { ...cleared, data: null } : readRun(db, scope, id, op);
}

// The execution lease is private and distinct from the client's request ID.
// A read-only step can reclaim its own ID after timeout. A provider call with
// an unknown outcome always needs a new, explicitly confirmed request.
export async function claimRun(db, scope, { id, version, requestId, retry = false, model }, previous) {
  const args = key(scope, id);
  if (!Number.isSafeInteger(version) || version < 0 || !uuid(requestId) ||
      typeof model !== 'boolean' || typeof retry !== 'boolean') fail(400);
  const lease = crypto.randomUUID();
  const reuse = previous?.id === id && previous.version === version && previous.data != null &&
    previous[contextKey] !== 'summary';
  const row = await db.prepare(`UPDATE investigations
    SET status='running',request_id=?,lease=?,lease_until=min(created+7200,unixepoch()+?),model=?,expires=${renew}
    WHERE ${owner} AND version=? AND expires>unixepoch() ${reuse ? 'AND input_hash=?' : ''}
      AND ((status='ready' AND request_id IS NOT ?)
        OR (status='running' AND model=0 AND lease_until<=unixepoch())
        OR (?=1 AND request_id IS NOT ? AND
          (status='unknown' OR (status='running' AND model=1 AND lease_until<=unixepoch()))))
    RETURNING ${header}${reuse ? '' : ',data'}`)
    .bind(requestId, lease, model ? aiLimits.generate.leaseSeconds : 45, Number(model),
      ...args, version, ...(reuse ? [previous.hash] : []), requestId, Number(retry && model), requestId).first();
  if (!row) return { claimed: false, run: await readRun(db, scope, id, previous?.[contextKey] && 'status') };
  row[leaseKey] = lease;
  row.data = reuse ? previous.data : JSON.parse(row.data);
  if (reuse && previous[contextKey]) row[contextKey] = previous[contextKey];
  return { claimed: true, run: row };
}

// The model reads immutable input/history. receiveTools appends at most one
// assistant message and eight tool results. Restore the retained fields from
// the same leased row, inside the guarded update. Terminal saves omit state
// entirely and must discard the old input and history.
function checkpoint(claim, data) {
  const context = claim[contextKey];
  if (!context || context.state !== data?.state) return { sql: '?', values: [encode(data)] };
  const { history, ...state } = data.state;
  delete state.input;
  const values = [encode({ ...data, state })];
  const tail = history.slice(context.offset);
  let messages = "data->'$.state.history'";
  if (tail.length) {
    if (tail.length > 9) fail(400);
    const append = tail.map(item => `,'$[#]',json(?${values.push(encode(item))})`).join('');
    messages = `json_insert(${messages}${append})`;
  }
  return { sql: `json_set(?1,'$.state.input',data->'$.state.input','$.state.history',${messages})`, values };
}

export async function saveRun(db, scope, claim, { data, status }) {
  if (!claim?.[leaseKey] || !['ready','unknown','failed','choose','done'].includes(status)) fail(400);
  // Persist context, progress and usage in the same conditional write. A late
  // response cannot revive a cancelled run or commit another caller's step.
  const { sql, values } = checkpoint(claim, data);
  const held = `${owner} AND input_hash=? AND version=? AND request_id=? AND lease=?
    AND status='running' AND lease_until>unixepoch() AND expires>unixepoch()`;
  const args = [...key(scope, claim.id), claim.hash, claim.version, claim.requestId, claim[leaseKey]];
  // Numbered bindings allow the full-size check to reuse the same delta.
  const limit = sql === '?' ? '' : `AND length(CAST(${sql} AS BLOB))<=${maxBytes}`;
  const row = await db.prepare(`UPDATE investigations
    SET data=${sql},status=?,version=version+1,lease=NULL,lease_until=NULL,expires=${renew}
    WHERE ${held} ${limit}
    RETURNING ${header}`)
    .bind(...values, status, ...args).first();
  if (row) return { ...row, data };
  if (limit && await db.prepare(`SELECT 1 FROM investigations WHERE ${held}`).bind(...args).first()) fail(413);
  return readRun(db, scope, claim.id, claim[contextKey] && 'status');
}

export async function endRun(db, scope, id, op) {
  if (op !== 'ack' && op !== 'cancel') fail(400);
  const row = await db.prepare(`UPDATE investigations SET status=?,data=NULL,version=version+1,
      lease=NULL,lease_until=NULL,expires=unixepoch()
    WHERE ${owner} AND data IS NOT NULL AND expires>unixepoch() ${op === 'ack' ? "AND status='done'" : ''}
    RETURNING ${header}`)
    .bind(op === 'ack' ? 'acked' : 'cancelled', ...key(scope, id)).first();
  return row ? { ...row, data: null } : readRun(db, scope, id);
}

// Keep content-free tombstones for one day to make late starts idempotent.
export async function sweepRuns(db) {
  await db.batch([
    db.prepare(`UPDATE investigations SET ${expire} WHERE id IN (
      SELECT id FROM investigations WHERE expires<=unixepoch() AND data IS NOT NULL ORDER BY expires LIMIT 64)`),
    db.prepare(`DELETE FROM investigations WHERE id IN (
      SELECT id FROM investigations WHERE expires<=unixepoch()-86400 AND data IS NULL ORDER BY expires LIMIT 64)`),
  ]);
}
