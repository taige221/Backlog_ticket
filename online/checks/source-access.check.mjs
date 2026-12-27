import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withLocalStore } from '../../scripts/source-sync/local.mjs';
import { rollbackRepositories, syncRepositories } from '../../scripts/source-sync/sync.mjs';
import { openSourceTools, runSourceStep, sourceCatalog } from '../worker/source-d1.js';

const viewer = {
  environment: 'staging', site: 'https://synthetic.backlog.com', origin: 'https://demo.example.invalid',
  userId: 1, session: 'session-1', project: 'alpha', projectKey: 'A', remoteId: 101,
};
const beta = { ...viewer, userId: 2, session: 'session-2', project: 'beta', projectKey: 'B', remoteId: 102 };
const denied = { code: 'SOURCE_DENIED' };
const path = 'src/Same.ts';
const read = tools => tools.call('read_file', { repository: 'web', path }).then(row => row.text);
const countLeases = db => db.prepare('SELECT count(*) AS n FROM source_leases').first('n');

function snapshot(id, body) {
  const digest = createHash('sha256').update(body).digest('hex');
  return { id, sha: digest.slice(0, 40), ruleHash: 'a'.repeat(64), daily: true, label: 'Demo ' + id,
    purpose: 'Synthetic fixture', files: [{ path, digest, body }] };
}

async function fixture(t, run) {
  const root = await mkdtemp(join(tmpdir(), 'source-access-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await withLocalStore(root, async db => {
    for (const name of ['0001_access', '0002_project_identity', '0003_oauth', '0004_oauth_project_identity', '0005_oauth_cleanup',
      '0012_project_member_grants', '0013_project_source_grants']) {
      const sql = await readFile(new URL('../migrations/' + name + '.sql', import.meta.url), 'utf8');
      // Preserve semicolons inside a trigger body.
      const parts = name.endsWith('_identity') || name.endsWith('_cleanup') ? [sql] : sql.split(';');
      for (const part of parts) if (part.trim()) await db.prepare(part).run();
    }
    for (const { project, projectKey, remoteId, site, session } of [viewer, beta]) {
      await db.prepare('INSERT INTO projects VALUES(?,?,?,?,1,?)').bind(project, site, projectKey, project, remoteId).run();
      await db.prepare('INSERT INTO oauth_sessions VALUES(?,?,unixepoch()+3600)').bind('challenge-' + project, session).run();
    }
    // Both accounts belong to both projects. Only one has source access per project.
    for (const { environment, site, origin, userId, project } of [viewer, beta]) {
      for (const user of [1, 2]) {
        await db.prepare('INSERT INTO grants VALUES(?,?,?,?,?,?,?,1)')
          .bind(environment, site, origin, String(user), project, user, 'test').run();
      }
      await db.prepare("INSERT INTO source_grants VALUES(?,?,?,?,?,'web')")
        .bind(environment, site, origin, String(userId), project).run();
    }
    await syncRepositories(db, 'alpha', [snapshot('web', 'alpha-version-A'), snapshot('service', 'alpha-restricted')]);
    await syncRepositories(db, 'beta', [snapshot('web', 'beta-version-A')]);
    await run(db);
  });
}

test('source tools isolate identical repository IDs by viewer and project, with no partial grants', t => fixture(t, async db => {
  const catalog = await sourceCatalog(db, viewer);
  assert.deepEqual(catalog, [{ id: 'web', label: 'Demo web', purpose: 'Synthetic fixture',
    checkedAt: catalog[0].checkedAt, status: 'ready' }]);
  assert.equal(await openSourceTools(db, viewer, []), null);
  for (const ids of [['service'], ['web', 'service'], ['web', 'missing'], ['web', 'web'], ['../web'], [1]]) {
    await assert.rejects(openSourceTools(db, viewer, ids), denied);
  }
  for (const overrides of [
    { userId: 2, session: beta.session }, { userId: '1' }, { project: 'beta', projectKey: 'B', remoteId: 102 },
    { projectKey: 'B' }, { remoteId: 102 }, { environment: 'production' },
    { site: 'https://other.backlog.com' }, { origin: 'https://other.example.invalid' }, { session: 'unknown' },
  ]) {
    const other = { ...viewer, ...overrides };
    if (typeof other.userId === 'number') assert.deepEqual(await sourceCatalog(db, other), []);
    await assert.rejects(openSourceTools(db, other, ['web']), denied);
  }
  assert.equal(await countLeases(db), 0);
  const first = await openSourceTools(db, viewer, ['web']);
  const second = await openSourceTools(db, beta, ['web']);
  assert.equal(await read(first), '1: alpha-version-A\n');
  assert.equal(await read(second), '1: beta-version-A\n');
  await assert.rejects(first.call('read_file', { repository: 'service', path }));
  await assert.rejects(first.call('list_files', { bucket: 1 }));
  await first.close();
  await second.close();
  assert.equal(await countLeases(db), 0);
  await db.prepare(`INSERT INTO source_grants
    SELECT environment,issuer,audience,subject,project_id,'service' FROM source_grants WHERE project_id='alpha'`).run();
  const both = await openSourceTools(db, viewer, ['web', 'service']);
  assert.equal(await countLeases(db), 2);
  assert.deepEqual((await both.call('list_files', {})).items.map(item => item.repository).sort(), ['service', 'web']);
  await db.prepare("DELETE FROM source_grants WHERE repo='service'").run();
  await assert.rejects(read(both), denied);
  await both.close();
  assert.equal(await countLeases(db), 0);
}));

test('project member source access is per repository, never duplicates a personal grant and can be revoked', t => fixture(t, async db => {
  const { environment, site, origin } = viewer;
  const member = { ...viewer, userId: 2, session: beta.session };
  const catalog = async actor => (await sourceCatalog(db, actor)).map(r => r.id);
  await db.prepare("INSERT INTO project_member_grants VALUES (?,?,?,'alpha','A',101,1)")
    .bind(environment, site, origin).run();
  const allow = db.prepare("INSERT INTO project_source_grants VALUES (?,?,?,'alpha',?)");
  await allow.bind(environment, site, origin, 'web').run();
  assert.deepEqual(await catalog(member), ['web']);
  assert.deepEqual(await catalog(viewer), ['web']);
  await assert.rejects(openSourceTools(db, member, ['web', 'service']), denied);
  await allow.bind(environment, site, origin, 'service').run();
  assert.deepEqual(await catalog(viewer), ['service', 'web']);
  assert.deepEqual(await catalog(beta), ['web']);
  for (const change of [{ environment: 'production' }, { origin: 'other' }, { site: 'other' },
    { remoteId: 102 }, { projectKey: 'B' }, { session: 'expired' }]) {
    assert.deepEqual(await catalog({ ...member, ...change }), []);
  }
  await db.prepare("UPDATE grants SET enabled=0 WHERE project_id='alpha' AND subject='2'").run();
  assert.deepEqual(await catalog(member), []);
  await db.prepare("DELETE FROM grants WHERE project_id='alpha' AND subject='2'").run();
  const both = await openSourceTools(db, member, ['web', 'service']);
  assert.equal(await read(both), '1: alpha-version-A\n');
  assert.equal((await both.call('read_file', { repository: 'service', path })).text, '1: alpha-restricted\n');
  await db.prepare("DELETE FROM project_source_grants WHERE repo='service'").run();
  await assert.rejects(read(both), denied);
  await both.close();
  await db.prepare('UPDATE project_member_grants SET enabled=0').run();
  assert.deepEqual(await catalog(member), []);
  assert.deepEqual(await catalog(viewer), ['web']);
  await db.prepare('DELETE FROM project_member_grants').run();
  assert.equal(await db.prepare('SELECT count(*) AS n FROM project_source_grants').first('n'), 0);
  assert.equal(await countLeases(db), 0);
}));

test('source tools stop after OAuth, project, lease or grant revocation, including revocation during a read', t => fixture(t, async db => {
  const tools = await openSourceTools(db, viewer, ['web']);
  for (const [disable, restore] of [
    ["UPDATE projects SET enabled=0 WHERE id='alpha'", "UPDATE projects SET enabled=1 WHERE id='alpha'"],
    ["UPDATE grants SET enabled=0 WHERE subject='1'", "UPDATE grants SET enabled=1 WHERE subject='1'"],
    ["UPDATE oauth_sessions SET expires_at=unixepoch() WHERE session_hash='session-1'",
      "UPDATE oauth_sessions SET expires_at=unixepoch()+3600 WHERE session_hash='session-1'"],
  ]) {
    await db.prepare(disable).run();
    await assert.rejects(read(tools), denied);
    await assert.rejects(openSourceTools(db, viewer, ['web']), denied);
    await db.prepare(restore).run();
  }
  await db.prepare('UPDATE source_leases SET expires=unixepoch()').run();
  await assert.rejects(read(tools), denied);
  await tools.close();
  // Revoke after D1 returns rows but before the tool can deliver its answer.
  let revoked = false;
  let batches = 0;
  const during = await openSourceTools({
    prepare: query => db.prepare(query),
    async batch(statements) {
      const result = await db.batch(statements);
      if (++batches === 1) return result; // pin + selection
      await db.prepare("DELETE FROM source_grants WHERE project_id='alpha'").run();
      revoked = true;
      return result;
    },
  }, viewer, ['web']);
  assert.equal(revoked, false);
  await assert.rejects(during.call('list_files', { query: 'Same' }), denied);
  assert.equal(revoked, true);
  await assert.rejects(read(during), denied);
  await during.close();
  assert.deepEqual(await sourceCatalog(db, viewer), []);
  assert.equal(await countLeases(db), 0);
}));

const query = text => ({ name: 'search_code', input: { query: text } });
const readCall = { name: 'read_file', input: { repository: 'web', path, start: 1 } };

test('one source step coalesces two independent queries and safely reuses duplicate results', t => fixture(t, async db => {
  const groups = [];
  const measured = { prepare: sql => db.prepare(sql), async batch(statements) {
    groups.push(statements.length);
    return db.batch(statements);
  } };
  const run = (...calls) => runSourceStep(measured, viewer, ['web'], calls);
  const pair = await run(query('alpha'), query('version'), readCall);
  assert.equal(pair.consumed, 2);
  assert.deepEqual(groups.splice(0), [2, 2, 2, 2]);
  const dup = await run(query('alpha'), query('alpha'));
  assert.deepEqual(groups.splice(0), [2, 1, 1, 2]);
  assert.deepEqual(dup.results, pair.results);
  dup.results[0].items.length = 0;
  assert.equal(dup.results[1].items.length, 1);
  const short = await run(query('absent'), query('version'), { name: 'read_file', input: { ...readCall.input, end: 10 } });
  assert.equal(short.consumed, 3);
  assert.equal(short.results[0].items.length, 0);
  assert.equal(short.results[1].items.length, 1);
  assert.equal(short.results[2].text, '1: alpha-version-A\n');
  await assert.rejects(run(query('alpha'), { name: 'search_code', input: { query: 'alpha', bucket: 1 } }));
  await assert.rejects(run(query('alpha'), { name: 'search_code', input: { query: 'alpha', repository: 'service' } }));
  await assert.rejects(run({name:'search_code',input:{query:'alpha',cursor:'invalid'}}));
  await assert.rejects(runSourceStep(db, viewer, [], [readCall]), denied);
  assert.equal(await countLeases(db), 0);
}));

test('split reads reauthorize and refuse a replacement build, including after rollback', t => fixture(t, async db => {
  const queue = [query('alpha'), readCall];
  const run = (calls, expected) => runSourceStep(db, viewer, ['web'], calls, expected);
  const first = await run(queue);
  assert.equal(first.consumed, 1);
  assert.equal(await countLeases(db), 0);
  const next = () => run(queue.slice(first.consumed), first.version);
  assert.equal((await next()).results[0].text, '1: alpha-version-A\n');
  await db.prepare("UPDATE grants SET enabled=0 WHERE project_id='alpha'").run();
  await assert.rejects(next(), denied);
  await db.prepare("UPDATE grants SET enabled=1 WHERE project_id='alpha'").run();
  await syncRepositories(db, 'alpha', [snapshot('web', 'alpha-version-B')]);
  await assert.rejects(next(), {code:'SOURCE_CHANGED'});
  const second = await run(queue);
  await rollbackRepositories(db, 'alpha', ['web']);
  await assert.rejects(run([readCall], second.version), {code:'SOURCE_CHANGED'});
  assert.equal((await next()).results[0].text, '1: alpha-version-A\n');
  assert.equal(await countLeases(db), 0);
}));

test('wide results, cursors and long reads defer remaining work without losing it', t => fixture(t, async db => {
  await syncRepositories(db, 'alpha', [snapshot('web', 'alpha line\n'.repeat(30))]);
  const run = (calls, version) => runSourceStep(db, viewer, ['web'], calls, version);
  const shortRead = { ...readCall, input: { ...readCall.input, end: 5 } };
  const first = await run([query('alpha'), shortRead]);
  assert.equal(first.consumed, 1);
  const { cursor } = first.results[0];
  assert.ok(cursor);
  const page = await run([{ name: 'search_code', input: { query: 'alpha', cursor } }, query('line')], first.version);
  assert.equal(page.consumed, 1);
  assert.equal(page.results[0].items[0].line, 6);
  const long = { ...readCall, input: { ...readCall.input, end: 21 } };
  const queue = [query('absent'), long];
  const deferred = await run(queue, first.version);
  assert.equal(deferred.consumed, 1);
  const next = await run(queue.slice(deferred.consumed), deferred.version);
  assert.equal(next.results[0].end, 21);
  assert.equal(await countLeases(db), 0);
}));

test('a grant lost during the combined lookup blocks the entire step and frees the lease', t => fixture(t, async db => {
  let batches = 0;
  const revoke = { prepare: sql => db.prepare(sql), async batch(statements) {
    const result = await db.batch(statements);
    if (++batches === 2) await db.prepare("DELETE FROM source_grants WHERE project_id='alpha'").run();
    return result;
  } };
  await assert.rejects(runSourceStep(revoke, viewer, ['web'], [query('alpha'),query('version')]), denied);
  assert.equal(await countLeases(db), 0);
}));

test('daily source freshness is per repository, expired versions reject new runs', t => fixture(t, async db => {
  const age = seconds => db.prepare("UPDATE source_slots SET checked_at=unixepoch()-? WHERE project='alpha' AND repo='web'")
    .bind(seconds).run();
  await age(36 * 3600);
  assert.equal((await sourceCatalog(db, viewer))[0].status, 'stale');
  const held = await openSourceTools(db, viewer, ['web']);
  await age(72 * 3600);
  assert.equal((await sourceCatalog(db, viewer))[0].status, 'expired');
  await assert.rejects(openSourceTools(db, viewer, ['web']), denied);
  assert.equal((await sourceCatalog(db, beta))[0].status, 'ready');
  assert.equal(await read(held), '1: alpha-version-A\n');
  await held.close();
  assert.equal(await countLeases(db), 0);
}));

test('an offline check cannot renew remote freshness, and new rules revoke old reads', t => fixture(t, async db => {
  const old = await openSourceTools(db, viewer, ['web']);
  const scan = { ...snapshot('web', 'alpha-version-B'), ruleHash: 'b'.repeat(64), tracksRemote: true };
  await syncRepositories(db, 'alpha', [scan]);
  await assert.rejects(read(old), denied);
  await old.close();
  await assert.rejects(openSourceTools(db, viewer, ['web']), denied);
  assert.equal((await sourceCatalog(db, viewer))[0].status, 'expired');
  await syncRepositories(db, 'alpha', [{ ...scan, fetched: true }]);
  assert.equal((await sourceCatalog(db, viewer))[0].status, 'ready');
  const fresh = await openSourceTools(db, viewer, ['web']);
  assert.equal(await read(fresh), '1: alpha-version-B\n');
  await fresh.close();
}));

test('published versions stay pinned until release even after the rollback protection period', t => fixture(t, async db => {
  const a = await openSourceTools(db, viewer, ['web']);
  await syncRepositories(db, 'alpha', [snapshot('web', 'alpha-version-B')]);
  const b = await openSourceTools(db, viewer, ['web']);
  assert.notEqual(a.snapshots[0].sha, b.snapshots[0].sha);
  assert.equal(await read(a), '1: alpha-version-A\n');
  assert.equal(await read(b), '1: alpha-version-B\n');
  const next = () => syncRepositories(db, 'alpha', [snapshot('web', 'alpha-version-C')]);
  await db.prepare("UPDATE source_slots SET protect_until=0 WHERE project='alpha' AND phase='retired'").run();
  await assert.rejects(next(), { code: 'SOURCE_PROTECTED' });
  assert.equal(await read(a), '1: alpha-version-A\n');
  await a.close();
  await assert.rejects(read(a), denied);
  await next();
  assert.equal(await read(b), '1: alpha-version-B\n');
  await b.close();
  const c = await openSourceTools(db, viewer, ['web']);
  assert.equal(await read(c), '1: alpha-version-C\n');
  await c.close();
  assert.equal(await countLeases(db), 0);
}));
