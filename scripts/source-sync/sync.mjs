// Trusted maintenance code. No HTTP handler or browser-controlled SQL.
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { safePath } from '../../src/source.js';
import { loadManifest, manifestHash, saveManifest, stride } from './manifests.mjs';

const name = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const pairs = /(?=([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2}))/gu;
const sql = (db, query, ...args) => db.prepare(query).bind(...args);
const indexVersion = 'v1:';
const protection = 12 * 3600;

function fail(code = 'SOURCE_INVALID') {
  throw Object.assign(new Error(code), { code });
}

function validate(project, ids) {
  if (!name(project) || !Array.isArray(ids) || !ids.length || ids.some(id => !name(id)) ||
      new Set(ids).size !== ids.length) fail();
}

function prepare(scan) {
  const { id, sha, files, ruleHash, label = id, purpose = '', daily = false, maxAgeHours } = scan;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || !/^[a-f0-9]{64}$/.test(ruleHash) || scan.excluded?.suspicious ||
      typeof label !== 'string' || !label.trim() || label.length > 80 || typeof purpose !== 'string' ||
      purpose.length > 300 || typeof daily !== 'boolean' || (maxAgeHours !== undefined &&
      (!Number.isInteger(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 8760))) fail();
  const base = { id, sha, rules: indexVersion + ruleHash, fetched: Number(scan.fetched === true),
    remote: Number(scan.tracksRemote === true),
    metadata: [label, purpose, Number(daily), (maxAgeHours ?? (daily ? 72 : 0)) * 3600] };
  if (scan.unchanged === true && files === undefined) return base;
  if (!Array.isArray(files) || !files.length || files.length >= stride) fail();
  const paths = new Set();
  for (const { path, body, digest } of files) {
    if (typeof path !== 'string' || !path.isWellFormed() || /[\\\0-\x1f\x7f]/.test(path) ||
        !safePath(path) || path.split('/').some(p => !p || p === '.' || p === '..') ||
        paths.has(path) || typeof body !== 'string' || !body.isWellFormed() || body.includes('\0') ||
        Buffer.byteLength(body) > 256 * 1024 || hash(body) !== digest) fail();
    paths.add(path);
  }
  const ordered = [...files].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = manifestHash(ordered);
  return { ...base, manifest, files: ordered };
}

function guard(db, query, ...args) {
  return sql(db, 'INSERT INTO source_assert(ok) SELECT 0 WHERE NOT EXISTS (' + query + ')', ...args);
}

async function commit(db, statements) {
  try { return await db.batch(statements); }
  catch (error) {
    if (/CHECK constraint failed: ok|UNIQUE constraint failed: source_slots/.test(error.message)) fail('SOURCE_CONFLICT');
    throw error;
  }
}

export async function sourceStatus(db, project, ids) {
  validate(project, ids);
  const { results } = await sql(db, `SELECT repo AS id,sha,checked_at AS checkedAt,file_count AS files,
    label,purpose,daily,max_age AS maxAgeSeconds,fetched_at AS fetchedAt,
    CASE WHEN files_dirty=0 THEN rules ELSE '' END AS rules FROM source_slots
    WHERE project=? AND phase='active' AND repo IN (SELECT value FROM json_each(?)) ORDER BY repo`,
    project, JSON.stringify(ids)).all();
  return results.map(({ rules, ...status }) => ({
    ...status, ruleHash: rules.startsWith(indexVersion) ? rules.slice(indexVersion.length) : null,
  }));
}

// Never compare against the currently published slot. The inactive slot can be
// several releases behind, empty, or partly written by an interrupted build.
async function inventory(db, bucket) {
  const rows = new Map();
  let after = bucket * stride - 1;
  for (;;) {
    const { results } = await sql(db, `SELECT id,path,digest FROM source_files NOT INDEXED
      WHERE bucket=? AND id>? AND id<? ORDER BY id LIMIT 400`, bucket, after, (bucket + 1) * stride).all();
    for (const item of results) rows.set(item.path, item);
    if (results.length < 400) return rows;
    after = results.at(-1).id;
  }
}

function delta(bucket, old, files) {
  const wanted = new Set(files.map(f => f.path));
  const moves = new Map(), used = new Set();
  for (const row of old.values()) {
    if (wanted.has(row.path)) used.add(row.id);
    else {
      if (!moves.has(row.digest)) moves.set(row.digest, []);
      moves.get(row.digest).push(row);
    }
  }
  const rename = [], edit = [], insert = [];
  for (const f of files) {
    const prev = old.get(f.path);
    if (prev) {
      if (prev.digest !== f.digest) edit.push({ action: 'modified', id: prev.id, previous: prev, file: f });
    } else {
      const moved = moves.get(f.digest)?.pop();
      if (moved) {
        used.add(moved.id);
        rename.push({ action: 'renamed', id: moved.id, previous: moved, file: f });
      } else insert.push({ action: 'added', file: f });
    }
  }
  const drop = [...old.values()].filter(v => !used.has(v.id)).map(v => ({ action: 'deleted', id: v.id, previous: v }));
  let id = bucket * stride;
  for (const item of insert) {
    while (used.has(id)) id++;
    item.id = id++;
  }
  return [...drop, ...rename, ...edit, ...insert];
}

function shortTerms(body) {
  return [...new Set(Array.from(body.matchAll(pairs), m => m[1]))].sort().join(' ');
}

function change(db, bucket, { action, id, file, previous }) {
  const match = ' WHERE id=? AND bucket=? AND path=? AND digest=? RETURNING id';
  const args = previous && [id, bucket, previous.path, previous.digest];
  if (action === 'deleted') return sql(db, 'DELETE FROM source_files' + match, ...args);
  const {path, digest, body} = file;
  if (action === 'renamed') return sql(db,
    'UPDATE source_files SET path=?,path_fold=?' + match, path, path.toLowerCase(), ...args);
  const short = shortTerms(body);
  if (action === 'modified') return sql(db,
    'UPDATE source_files SET digest=?,body=?,short=?' + match, digest, body, short, ...args);
  return sql(db, 'INSERT INTO source_files(id,bucket,path,path_fold,digest,body,short) VALUES(?,?,?,?,?,?,?) RETURNING id',
    id, bucket, path, path.toLowerCase(), digest, body, short);
}

function* batches(changes) {
  let batch = [], bytes = 0;
  for (const entry of changes) {
    const size = entry.file && entry.action !== 'renamed' ? Buffer.byteLength(entry.file.body) : 0;
    if (batch.length && (batch.length >= 32 || bytes + size > 256 * 1024)) {
      yield batch;
      batch = []; bytes = 0;
    }
    batch.push(entry);
    bytes += size;
  }
  if (batch.length) yield batch;
}

// Probe every eligible file in each index. A global integrity-check would
// also scan unrelated repositories. Keep that for explicit maintenance.
function probe(value) {
  const piece = Array.from(value.slice(0, 6)).slice(0, 3);
  return piece.length < 3 ? null : '"' + piece.join('').replaceAll('"', '""') + '"';
}

async function verifyIndexes(db, files, entries) {
  for (let i = 0; i < files.length; i += 128) {
    const tests = files.slice(i, i + 128).map(({ path, body }, offset) => ({
      id: entries[i + offset].id, b: probe(body), p: probe(path.toLowerCase()), s: shortTerms(body).split(' ',1)[0] || null,
    }));
    const missing = await sql(db, `SELECT 1 FROM json_each(?) j WHERE
      (j.value->>'b' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM source_body WHERE rowid=j.value->>'id' AND source_body MATCH (j.value->>'b'))) OR
      (j.value->>'p' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM source_path WHERE rowid=j.value->>'id' AND source_path MATCH (j.value->>'p'))) OR
      (j.value->>'s' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM source_short WHERE rowid=j.value->>'id' AND source_short MATCH (j.value->>'s')))
      LIMIT 1`, JSON.stringify(tests)).first();
    if (missing) fail('SOURCE_INDEX');
  }
}

export async function verifyAllIndexes(db) {
  await db.batch(checkIndexes(db));
}

const indexes = ['source_body', 'source_path', 'source_short'];
const checkIndexes = db => indexes.map(t => db.prepare(`INSERT INTO ${t}(${t},rank) VALUES('integrity-check',1)`));

// External-content FTS5 rebuilds read the entire table. Never implicitly run
// this from a scoped sync, even after detecting a damaged candidate.
export async function repairIndexes(db, project, ids) {
  validate(project, ids);
  const args = [project, JSON.stringify(ids)];
  const allowed = `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM source_slots
    WHERE project<>? OR repo NOT IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM source_files f LEFT JOIN source_slots s ON s.bucket=f.bucket WHERE s.bucket IS NULL)`;
  if (!await sql(db, allowed, ...args).first()) fail('SOURCE_DENIED');
  await commit(db, [
    guard(db, allowed, ...args),
    ...indexes.map(t => db.prepare(`INSERT INTO ${t}(${t}) VALUES('rebuild')`)),
    ...checkIndexes(db),
    db.prepare('UPDATE source_slots SET needs_reset=1 WHERE needs_reset=2'),
  ]);
  return { repaired: true };
}

// The CLI holds a local exclusive lock. The database still checks the project
// revision and the build on every write to reject stale and replayed requests.
function current(db, project, revision) {
  return guard(db, 'SELECT 1 FROM source_projects WHERE project=? AND revision=?', project, revision);
}

async function stage(db, project, revision, input, onBatch, manifestDir) {
  const { id, sha, rules, manifest, files, metadata } = input;
  const rows = (await sql(db, 'SELECT * FROM source_slots WHERE project=? AND repo=?', project, id).all()).results;
  const prev = rows.find(row => row.phase === 'active');
  const counts = { added: 0, modified: 0, deleted: 0, renamed: 0, batches: 0 };
  const member = { id, before: prev?.build ?? null, previousRelease: prev?.release ?? null, counts, metadata,
    remote: input.remote, fetched: input.fetched };
  if (prev && !prev.files_dirty && prev.sha === sha && prev.rules === rules && (!files || prev.manifest === manifest)) {
    return { ...member, after: prev.build };
  }
  if (!files) fail('SOURCE_CONFLICT');
  const other = rows.find(row => ['building','verified'].includes(row.phase)) ??
    (rows.length > 1 && rows.find(row => row.phase === 'retired'));
  if (other?.needs_reset === 2) fail('SOURCE_INDEX');
  let reset = Number(Boolean(other?.needs_reset || other?.files_dirty));
  const build = randomUUID();
  const make = [current(db, project, revision)];
  if (!other) {
    make.push(sql(db, `INSERT INTO source_slots(project,repo,slot,phase,build,sha,rules,manifest,file_count,label,purpose,daily,max_age)
      VALUES(?,?,?,'building',?,?,?,?,?,?,?,?,?) RETURNING bucket`, project, id, rows.length ? 1-rows[0].slot : 0,
      build, sha, rules, manifest, files.length, ...metadata));
  } else {
    make.push(sql(db, `UPDATE source_slots SET phase='building',build=?,sha=?,rules=?,manifest=?,file_count=?,
      label=?,purpose=?,daily=?,max_age=?,part=0,checked_at=0,fetched_at=0,release=NULL,protect_until=0,
      files_dirty=0,needs_reset=?
      WHERE bucket=? AND build=? AND phase=? AND part=? AND needs_reset=? AND files_dirty=? AND protect_until<=unixepoch()
      AND NOT EXISTS (SELECT 1 FROM source_leases WHERE build=? AND expires>unixepoch()) RETURNING bucket`,
      build, sha, rules, manifest, files.length, ...metadata, reset,
      other.bucket, other.build, other.phase, other.part, other.needs_reset, other.files_dirty, other.build));
  }
  const slot = (await commit(db, make))[1].results[0];
  if (!slot) fail('SOURCE_PROTECTED');
  const { bucket } = slot;
  const old = !other ? new Map() : await loadManifest(manifestDir, other) ?? await inventory(db, bucket);
  // A failed content/index verification invalidates even apparently unchanged
  // files. Rebuild this slot from the supplied manifest on the next attempt.
  const pending = reset
    ? [...delta(bucket,old,[]), ...delta(bucket,new Map(),files)]
    : delta(bucket, old, files);
  const changedIds = new Map(pending.filter(item => item.file).map(item => [item.file.path, item.id]));
  const entries = files.map(({ path, digest }) => ({ id: changedIds.get(path) ?? old.get(path).id, path, digest }));
  const valid = () => guard(db, `SELECT 1 FROM source_slots WHERE bucket=? AND build=? AND phase='building'
    AND part=? AND files_dirty=0 AND needs_reset=?`, bucket, build, counts.batches, reset);
  try {
    for (const batch of batches(pending)) {
      // Rebuilds delete the old rows first. Once those are gone, retries
      // may reuse every committed insertion, just like a regular sync.
      const nextReset = Number(reset && counts.deleted + batch.length < old.size);
      const receipts = await commit(db, [current(db, project, revision), valid(),
        ...batch.map(item => change(db, bucket, item)),
        sql(db, 'UPDATE source_slots SET part=part+1,files_dirty=0,needs_reset=? WHERE bucket=?', nextReset, bucket)]);
      if (batch.some(({ id }, i) => receipts[i + 2].results[0]?.id !== id)) fail('SOURCE_VERIFY');
      reset = nextReset;
      for (const item of batch) counts[item.action]++;
      counts.batches++;
      await onBatch?.({ id, ...counts });
    }
    const state = await sql(db, 'SELECT files_dirty FROM source_slots WHERE bucket=? AND build=?', bucket, build).first();
    if (!state) fail('SOURCE_CONFLICT');
    if (state.files_dirty) fail('SOURCE_VERIFY');
    await verifyIndexes(db, files, entries);
    const verified = await commit(db, [current(db, project, revision), valid(),
      sql(db, "UPDATE source_slots SET phase='verified',needs_reset=0 WHERE bucket=? RETURNING *", bucket)]);
    await saveManifest(manifestDir, verified[2].results[0], entries);
  } catch (error) {
    const damaged = error.code === 'SOURCE_INDEX' || /SQLITE_CORRUPT/.test(error.message);
    if (damaged || error.code === 'SOURCE_VERIFY') await sql(db,
      "UPDATE source_slots SET needs_reset=? WHERE build=? AND phase='building'", damaged ? 2 : 1, build).run();
    if (damaged) fail('SOURCE_INDEX');
    throw error;
  }
  return { ...member, after: build };
}

async function revisionOf(db, project) {
  return (await sql(db, 'SELECT revision FROM source_projects WHERE project=?', project).first())?.revision;
}

// The partial unique index makes two active slots for one repository impossible.
// Guard and publish every selected member in one short transaction.
async function publish(db, project, revision, group, rollback = false) {
  const token = randomUUID();
  const changed = group.some(item => item.after !== item.before);
  const actions = [current(db, project, revision)];
  for (const { id, before, after, metadata, previousRelease, remote, fetched } of group) {
    if (before) actions.push(guard(db, `SELECT 1 FROM source_slots WHERE project=? AND repo=? AND build=? AND phase='active'
      AND (files_dirty=0 OR ?)`, project, id, before, Number(before !== after)));
    if (before !== after) {
      if (after) actions.push(guard(db, 'SELECT 1 FROM source_slots WHERE project=? AND repo=? AND build=? AND phase=? AND files_dirty=0',
        project, id, after, rollback ? 'retired' : 'verified'));
      if (before) actions.push(sql(db, `UPDATE source_slots SET phase='retired',protect_until=unixepoch()+? WHERE build=?`,
        protection, before));
    }
    if (!after) continue; // Undo a new repository introduced with the rest of this release.
    if (rollback) {
      actions.push(sql(db, "UPDATE source_slots SET phase='active',protect_until=0,release=? WHERE build=?", previousRelease, after));
    } else {
      actions.push(sql(db, `UPDATE source_slots SET phase='active',checked_at=unixepoch(),label=?,purpose=?,daily=?,max_age=?,
        tracks_remote=?,fetched_at=CASE WHEN ? THEN unixepoch() ELSE fetched_at END,release=? WHERE build=?`,
        ...metadata, remote, fetched, changed ? token : previousRelease, after));
    }
  }
  if (changed && !rollback) {
    const members = group.map(({id,before,after,previousRelease}) => ({id,before,after,previousRelease}));
    actions.push(sql(db, 'INSERT INTO source_releases(token,project,members) VALUES(?,?,?)',
      token, project, JSON.stringify(members)));
  }
  actions.push(sql(db, 'UPDATE source_projects SET revision=revision+1 WHERE project=?', project));
  actions.push(sql(db, 'DELETE FROM source_leases WHERE expires<=unixepoch()'));
  // Keep the previous release for unchanged members of a joint publication.
  actions.push(sql(db, `DELETE FROM source_releases WHERE project=? AND NOT EXISTS
    (SELECT 1 FROM json_each(source_releases.members) m JOIN source_slots s ON s.build=m.value->>'after')`, project));
  await commit(db, actions);
}

export async function syncRepositories(db, project, scans, { onBatch, manifestDir } = {}) {
  if (!Array.isArray(scans) || (manifestDir !== undefined && (typeof manifestDir !== 'string' || !isAbsolute(manifestDir)))) fail();
  const ids = scans.map(s => s?.id);
  validate(project, ids);
  const inputs = scans.map(prepare);
  await sql(db, 'INSERT OR IGNORE INTO source_projects(project) VALUES(?)', project).run();
  const revision = await revisionOf(db, project);
  const group = [];
  for (const input of inputs) group.push(await stage(db, project, revision, input, onBatch, manifestDir));
  await publish(db, project, revision, group);
  return group.map(({id, before, after, counts}) => ({id, changed: before !== after, ...counts}));
}

export async function rollbackRepositories(db, project, ids, rules) {
  validate(project, ids);
  const revision = await revisionOf(db, project);
  const { results } = await sql(db, `SELECT s.repo,s.build,s.rules,r.members FROM source_slots s JOIN source_releases r
    ON r.token=s.release AND s.project=r.project WHERE s.project=? AND s.phase='active'
    AND s.repo IN (SELECT value FROM json_each(?))`, project, JSON.stringify(ids)).all();
  if (results.length !== ids.length || results.some(r => r.members !== results[0].members)) fail('SOURCE_ROLLBACK');
  const members = JSON.parse(results[0].members);
  if (members.length !== ids.length || !members.some(m => m.before)) fail('SOURCE_ROLLBACK');
  for (const {id,before,after} of members) {
    const active = results.find(r => r.repo === id && r.build === after);
    if (!active || (rules && active.rules !== indexVersion + rules.get(id))) fail('SOURCE_ROLLBACK');
    if (before && before !== after && !await sql(db, `SELECT 1 FROM source_slots WHERE project=? AND repo=?
        AND phase='retired' AND files_dirty=0 AND build=? AND rules=?`, project, id, before, active.rules).first()) fail('SOURCE_ROLLBACK');
  }
  const group = members.map(({id, before, after, previousRelease}) => ({id, before: after, after: before, previousRelease}));
  await publish(db, project, revision, group, true);
  // A failed read after the transaction must not invite another rollback.
  try { return await sourceStatus(db, project, ids); }
  catch { fail('SOURCE_ROLLBACK_APPLIED'); }
}
