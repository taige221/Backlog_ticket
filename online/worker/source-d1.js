import { searchSource } from './source-search.js';
import { workbenchGrant } from './access.js';

// Only a server-created workbench scope, after live project membership checks,
// may enter here. Never bind these tools to an HTTP route or trust a client role.
// An overlapping personal and project grant must yield just one row per slot.
const authorized = `
  FROM source_slots s
  WHERE EXISTS (SELECT 1 ${workbenchGrant}
    AND p.id=? AND p.project_key=? AND p.backlog_project_id=? AND p.id=s.project
    AND (
      EXISTS (SELECT 1 FROM source_grants r
        WHERE r.environment=g.environment AND r.issuer=g.issuer AND r.audience=g.audience
          AND r.subject=g.subject AND r.project_id=p.id AND r.repo=s.repo)
      OR (m.enabled=1 AND EXISTS (SELECT 1 FROM project_source_grants r
        WHERE r.environment=m.environment AND r.issuer=m.issuer AND r.audience=m.audience
          AND r.project_id=p.id AND r.repo=s.repo))
    ))
    AND EXISTS (SELECT 1 FROM oauth_sessions WHERE session_hash=? AND expires_at>unixepoch())`;

function deny(code = 'SOURCE_DENIED') {
  throw Object.assign(new Error(code), { code });
}

function identity(viewer) {
  const { environment, site, origin, userId, project, projectKey, remoteId, session } = viewer;
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(remoteId) ||
      ![environment, site, origin, project, projectKey, session].every(v => typeof v === 'string' && v)) deny();
  return [environment, site, origin, String(userId), userId, project, projectKey, remoteId, session];
}

const lastCheck = '(CASE WHEN s.tracks_remote=1 THEN s.fetched_at ELSE s.checked_at END)';
const fresh = `s.phase='active' AND (s.max_age=0 OR ${lastCheck}+s.max_age>unixepoch())`;
const pinned = `s.phase IN ('active','retired')
    AND EXISTS (SELECT 1 FROM source_slots a WHERE a.project=s.project AND a.repo=s.repo
      AND a.phase='active' AND a.rules=s.rules)
    AND EXISTS (SELECT 1 FROM source_leases l WHERE l.build=s.build AND l.token=? AND l.expires>unixepoch())`;

// Recheck the catalog or the entire pinned set when claiming a provider call.
// Only fixed SQL is interpolated. All identities, IDs and tokens are bindings.
export function sourceGuard(viewer, ids, token) {
  return {
    sql: `AND (SELECT count(*) ${authorized} AND ${token ? pinned : fresh}
      AND s.repo IN (SELECT value FROM json_each(?)))=?`,
    args: [...identity(viewer), ...(token ? [token] : []), JSON.stringify(ids), ids.length],
  };
}

export async function sourceCatalog(db, viewer) {
  const rows = await db.prepare(`SELECT s.repo AS id,s.label,s.purpose,${lastCheck} AS checkedAt,
      CASE WHEN s.max_age>0 AND unixepoch()>=${lastCheck}+s.max_age THEN 'expired'
           WHEN s.daily=1 AND unixepoch()>=${lastCheck}+129600 THEN 'stale'
           ELSE 'ready' END AS status
      ${authorized} AND s.phase='active' ORDER BY s.repo`).bind(...identity(viewer)).all();
  return rows.results;
}

function validateIds(ids) {
  if (!Array.isArray(ids) || ids.length > 12 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id))) deny();
}

function complete(ids, { results }) {
  if (results.length !== ids.length || results.some(row => !ids.includes(row.id)) ||
      new Set(results.map(row => row.id)).size !== ids.length) deny();
  return results;
}

// Model and status requests only need to know that the whole set is still
// authorized. Never recover file locations or transfer build hashes for them.
export function pinnedCheck(db, viewer, ids, token) {
  validateIds(ids);
  if (!token || !ids.length) deny();
  const statement = db.prepare(`SELECT s.repo AS id ${authorized} AND ${pinned}`)
    .bind(...identity(viewer), token);
  return { statement, verify: result => complete(ids, result) };
}

async function acquire(db, viewer, ids, resume, persistent = false) {
  validateIds(ids);
  if (!ids.length) return null;
  const args = identity(viewer);
  const token = resume ?? ((persistent ? 'p4:' : '') + crypto.randomUUID());
  // Pin the whole selection in one D1 statement. An incomplete selection is
  // released and rejected, never silently reduced to the subset available.
  const remove = () => db.prepare('DELETE FROM source_leases WHERE token=?').bind(token);
  const release = () => remove().run();
  const held = db.prepare(`SELECT s.repo AS id,s.bucket,s.build,${persistent ? '' : 's.sha,'}${lastCheck} AS checkedAt
    ${authorized} AND ${pinned}
    ORDER BY s.repo`).bind(...args, token);
  const pin = () => db.prepare(`INSERT INTO source_leases(build,token,expires)
    SELECT s.build,?,unixepoch()+7200 ${authorized} AND ${fresh}
    AND s.repo IN (SELECT value FROM json_each(?))`)
    .bind(token, ...args, JSON.stringify(ids));
  // In one transaction, pin and read back the entire authorized selection.
  // Partial grants never reach a search, even for a one-shot call.
  try {
    const pinned = resume ? await held.all() : (await db.batch([pin(), held]))[1];
    return {
      scope: complete(ids, pinned), release, token,
      check: async () => complete(ids, await held.all()),
      finish: async () => complete(ids, (await db.batch([held, remove()]))[0]),
    };
  } catch (error) {
    if (!resume) await release();
    throw error;
  }
}

// The token stays inside the checkpoint. A resumed investigation may still
// use a retired build, but only while its lease, grants and rules remain valid.
export async function investigationSources(db, viewer, ids, token) {
  const lease = await acquire(db, viewer, ids, token, true);
  if (!lease) deny();
  return {
    token: lease.token, check: lease.check, release: lease.release,
    snapshots: lease.scope.map(({id, build, checkedAt}) => ({id, build, checkedAt})),
    run: calls => consume(db, lease.scope, calls, lease.check, { ai: true }),
  };
}

export async function openSourceTools(db, viewer, ids) {
  const lease = await acquire(db, viewer, ids);
  if (!lease) return null;
  return {
    snapshots: lease.scope.map(({id, sha, checkedAt}) => ({id, sha, checkedAt})),
    async call(name, input) {
      const result = await searchSource(db, await lease.check(), name, input);
      // A grant can disappear or the lease can expire during a multi-query read.
      await lease.check();
      return result;
    },
    close: lease.release,
  };
}

// Queries issued together share a D1 round trip. Never combine statements
// from different leases. A failed batch rejects every participating lookup.
function coalesce(db) {
  let pending;
  return {
    prepare: text => db.prepare(text),
    async batch(statements) {
      if (!pending) {
        const group = { queries: [] };
        pending = group;
        group.result = Promise.resolve().then(() => {
          pending = undefined;
          return db.batch(group.queries);
        });
      }
      const start = pending.queries.length;
      pending.queries.push(...statements);
      return (await pending.result).slice(start, start + statements.length);
    },
  };
}

// Only merge independent first-page searches. Bound the number of SQL
// statements when many repositories are selected. A continuation always
// starts its own step.
function simple(call) {
  return (call?.name === 'search_code' || call?.name === 'list_files') &&
    call.input && call.input.cursor === undefined;
}

// Internal, server-managed queue. Pass the returned version back on each
// subsequent step. It identifies the builds, never grants access to them.
export async function runSourceStep(db, viewer, ids, calls, expectedVersion) {
  if (!Array.isArray(calls) || !calls.length) deny('SOURCE_INVALID');
  const lease = await acquire(db, viewer, ids);
  if (!lease) deny();
  try {
    const scope = lease.scope;
    const version = JSON.stringify([viewer.project, scope.map(r => [r.id, r.build])]);
    if (expectedVersion !== undefined && expectedVersion !== version) deny('SOURCE_CHANGED');
    const results = await consume(db, scope, calls, lease.check);
    await lease.finish();
    return { results, version, consumed: results.length };
  } catch (error) {
    await lease.release();
    throw error;
  }
}

async function consume(db, scope, calls, check, options) {
  const first = calls[0], second = calls[1];
  if (!first || typeof first.name !== 'string') deny('SOURCE_INVALID');
  const pair = scope.length <= 4 && simple(first) && simple(second);
  let results;
  if (!pair) {
    results = [await searchSource(db, scope, first.name, first.input, options)];
  } else {
    const batch = coalesce(db);
    const a = searchSource(batch, scope, first.name, first.input, options);
    // Invalid or unknown keys must still go through searchSource validation.
    const same = first.name === second.name && first.input.query === second.input.query &&
      first.input.repository === second.input.repository && !Array.isArray(second.input) &&
      typeof second.input === 'object' &&
      Object.keys(second.input).every(k => k === 'query' || k === 'repository');
    const b = same ? a : searchSource(batch, scope, second.name, second.input, options);
    const settled = await Promise.allSettled([a, b]);
    for (const item of settled) if (item.status === 'rejected') throw item.reason;
    results = [settled[0].value, same ? structuredClone(settled[0].value) : settled[1].value];
  }
  // A short, preplanned read may follow a small search result. Keep broad
  // results and long reads separate, even if the caller queued them together.
  const next = calls[results.length];
  if (simple(first) && next?.name === 'read_file' && Number.isSafeInteger(next.input?.end) &&
      next.input.end - (next.input.start ?? 1) < 20 && results.every(r => !r.truncated) &&
      results.reduce((n, r) => n + r.items.length, 0) <= 40) {
    const current = await check();
    results.push(await searchSource(db, current, next.name, next.input));
  }
  return results;
}
