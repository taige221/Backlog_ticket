import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { reserve, cancel, execute } from '../worker/queue.js';

let mf, db;
before(async () => {
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, modules: true, script: 'export default {}',
    d1Databases: { DB: 'queue' }, compatibilityDate: '2026-02-01',
  }), telemetry: { enabled: false } });
  db = await mf.getD1Database('DB');
  for (const file of ['0001_access', '0003_oauth', '0006_ai_queue', '0007_ai_usage', '0012_project_member_grants',
    '0015_ai_stop']) {
    const sql = await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8');
    const parts = sql.split(sql.includes('-- statement-breakpoint') ? '-- statement-breakpoint' : ';');
    for (const part of parts) if (part.trim()) await db.prepare(part).run();
  }
  await db.prepare("INSERT INTO projects VALUES ('a','site','A','A',1,42)").run();
  for (let i=0; i<7; i++) {
    await db.prepare("INSERT INTO grants VALUES ('staging','site','origin',?,'a',?,'Test',1)")
      .bind(String(i+1),i+1).run();
    await db.prepare('INSERT INTO oauth_sessions VALUES (?,?,unixepoch()+600)').bind('c'+i,'s'+i).run();
  }
});
after(async () => { await mf?.dispose(); });

const user = n => ({ actor: 'u' + n, project: 'a', session: 's' + n,
  environment:'staging', site:'site', origin:'origin', userId:n+1, projectKey:'A', remoteId:42 });
const uuid = () => crypto.randomUUID();
const stats = () => db.prepare('SELECT started,completed FROM ai_daily').first();

test('seven users share five execution slots across text and vision, with two FIFO waiters', async () => {
  const jobs = Array.from({ length: 7 }, (_, i) => [user(i), uuid(), i % 2 ? 'analyze' : 'generate']);
  const results = await Promise.all(jobs.map(args => reserve(db, ...args)));
  assert.deepEqual(results.map(x => x.position).sort(), [0, 0, 0, 0, 0, 1, 2]);
  const ready = jobs.filter((_, i) => results[i].ready);
  assert.equal(ready.length, 5);
  const a = ready[0];
  const first = jobs[results.findIndex(x => x.position === 1)];
  const second = jobs[results.findIndex(x => x.position === 2)];
  assert.equal(await reserve(db, { ...a[0], project: 'b', session: 'other' }, uuid(), 'analyze'), null);
  assert.equal(await reserve(db, a[0], a[1], a[2] === 'generate' ? 'analyze' : 'generate'), null);
  await assert.rejects(execute(db, ...first, () => assert.fail()), {status:429});
  assert.equal(await stats(), null);
  await assert.rejects(execute(db, { ...a[0], session: 'other' }, a[1], a[2], () => assert.fail()), {status:429});
  // Keep all five provider callbacks in flight while the next caller retries.
  const entered = ready.map(() => Promise.withResolvers());
  const pending = ready.map(() => Promise.withResolvers());
  const tasks = ready.map((job, i) => execute(db, ...job, () => {
    entered[i].resolve();
    return pending[i].promise;
  }));
  try {
    await Promise.all(tasks.map((task, i) => Promise.race([entered[i].promise, task])));
    await cancel(db, ...a);
    await assert.rejects(execute(db, ...a, () => assert.fail()), {status:429});
    await assert.rejects(execute(db, ...first, () => assert.fail()), {status:429});
    assert.deepEqual(await stats(), {started:5, completed:0});
    assert.equal((await reserve(db, ...first)).ready, false);
    pending[0].resolve('ok');
    assert.equal(await tasks[0], 'ok');
    assert.equal((await reserve(db, ...first)).ready, true);
    assert.deepEqual(await reserve(db, ...second), {ready:false, position:1});
    await assert.rejects(execute(db, ...first, () => assert.fail(), 5), {status:429});
    assert.deepEqual(await stats(), {started:5, completed:1});
    const duplicate = await Promise.allSettled([0,1].map(() => execute(db, ...first, () => 'result')));
    assert.equal(duplicate.filter(r=>r.status==='fulfilled').length,1);
    assert.equal((await reserve(db, ...second)).ready, true);
    await cancel(db, ...second);
    assert.equal(await reserve(db, ...second), null);
    pending[1].reject(new Error('upstream'));
    await assert.rejects(tasks[1], /upstream/);
  } finally {
    for (const call of pending) call.resolve();
    await Promise.allSettled(tasks);
  }
  assert.deepEqual(await stats(), {started:6, completed:5});
});

test('abandoned, cancelled and expired jobs never silently restart', async () => {
  const u = user(10), job = uuid();
  await reserve(db,u,job,'generate');
  await db.prepare('UPDATE ai_jobs SET expires=0 WHERE job=?').bind(job).run();
  await assert.rejects(execute(db,u,job,'generate', () => assert.fail()), {status:429});
  assert.equal(await reserve(db,u,job,'generate'),null);
  assert.ok((await reserve(db,u,uuid(),'analyze')).ready);
  await assert.rejects(reserve(db,u,'forged','generate'), {status:400});
});

test('revocation after joining the queue prevents an upstream call and usage charge', async () => {
  const initial = await stats();
  for (const revoke of ["UPDATE grants SET enabled=0 WHERE subject='1'",
    "UPDATE oauth_sessions SET session_hash=NULL WHERE session_hash='s1'"]) {
    const actor = user(revoke.includes('grants') ? 0 : 1);
    const job = uuid();
    assert.equal((await reserve(db,actor,job,'generate')).ready,true);
    await db.prepare(revoke).run();
    let sent = false;
    await assert.rejects(execute(db,actor,job,'generate',()=>{sent=true;}),{status:429});
    assert.equal(sent,false);
    await cancel(db,actor,job,'generate');
  }
  assert.deepEqual(await stats(), initial);
});

test('two actors racing for the last daily call make two single-statement claims and one close', async () => {
  await db.batch([db.prepare('DELETE FROM ai_jobs'), db.prepare('DELETE FROM ai_daily')]);
  const jobs = [user(2), user(3)].map(actor => [actor, uuid(), 'analyze']);
  for (const args of jobs) assert.equal((await reserve(db, ...args)).ready, true);
  let sent = 0;
  const calls = [];
  const measured = { prepare(sql) { calls.push(sql); return db.prepare(sql); } };
  const attempts = await Promise.allSettled(jobs.map(args => execute(measured, ...args, () => ++sent, 1)));
  assert.equal(sent, 1);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.status, 429);
  assert.equal(calls.length, 3); // Two single-statement claims, one successful close.
  for (const args of jobs) await cancel(db, ...args);
  assert.deepEqual(await stats(), { started: 1, completed: 1 });
  const rows = await db.prepare("SELECT started_day=date('now') AS today, succeeded FROM ai_jobs ORDER BY succeeded").all();
  assert.deepEqual(rows.results, [{ today: null, succeeded: 0 }, { today: 1, succeeded: 1 }]);
});

test('a rolled-back Worker can keep its explicit counters without triggering a second charge', async () => {
  const job = uuid();
  await reserve(db, user(2), job, 'generate');
  const [claim] = await db.batch([
    db.prepare("UPDATE ai_jobs SET phase='running' WHERE job=? AND phase='waiting'").bind(job),
    db.prepare(`INSERT INTO ai_daily (day, started, completed)
      SELECT '2001-03-01',1,0 WHERE changes() = 1 ON CONFLICT(day) DO UPDATE SET started=started+1`),
  ]);
  assert.equal(claim.meta.changes, 1);
  await db.batch([
    db.prepare("UPDATE ai_jobs SET phase='done' WHERE job=? AND phase='running'").bind(job),
    db.prepare("UPDATE ai_daily SET completed=completed+1 WHERE day='2001-03-01'"),
  ]);
  assert.deepEqual(await db.prepare("SELECT started,completed FROM ai_daily WHERE day='2001-03-01'").first(),
    { started: 1, completed: 1 });
  assert.deepEqual(await db.prepare('SELECT started_day,succeeded FROM ai_jobs WHERE job=?').bind(job).first(),
    { started_day: null, succeeded: 0 });
});

test('late successes stay on the start day and expired running leases never count as successes', async () => {
  const day = '2001-02-28';
  const start = db.prepare("UPDATE ai_jobs SET phase='running', started_day=? WHERE job=? AND phase='waiting'");
  const finish = db.prepare("UPDATE ai_jobs SET phase='done', succeeded=1 WHERE job=? AND phase='running'");
  const success = uuid(), stale = uuid();
  await reserve(db, user(2), success, 'generate');
  await start.bind(day, success).run();
  await finish.bind(success).run();
  await finish.bind(success).run();
  await reserve(db, user(3), stale, 'analyze');
  await start.bind(day, stale).run();
  await db.prepare("UPDATE ai_jobs SET expires=0 WHERE job=?").bind(stale).run();
  assert.equal(await reserve(db, user(3), stale, 'analyze'), null);
  await finish.bind(stale).run();
  assert.deepEqual(await db.prepare('SELECT started,completed FROM ai_daily WHERE day=?').bind(day).first(),
    { started: 2, completed: 1 });
});

test('running leases cover the model deadline without extending waiting or image reservations', async t => {
  const start = Math.floor(Date.now() / 1000);
  let now = start;
  t.mock.method(Date, 'now', () => now * 1000);
  const actor = user(2);
  for (const [action, seconds] of [['generate', 210], ['analyze', 90]]) {
    const job = uuid();
    const expiry = () => db.prepare('SELECT expires FROM ai_jobs WHERE job=?').bind(job).first('expires');
    assert.equal((await reserve(db, actor, job, action)).ready, true);
    assert.equal(await expiry(), now + 35);
    await execute(db, actor, job, action, async () => {
      assert.equal(await expiry(), now + seconds);
      now += seconds - 1;
      assert.equal(await reserve(db, actor, uuid(), action), null);
    });
  }
});

test('stopping a running call frees only its owner, without releasing a provider slot or losing usage', async () => {
  await db.batch([db.prepare('DELETE FROM ai_jobs'), db.prepare('DELETE FROM ai_daily')]);
  const actor = user(2);
  for (const action of ['generate', 'analyze']) {
    const job = uuid(), next = uuid();
    assert.equal((await reserve(db, actor, job, action)).ready, true);
    await execute(db, actor, job, action, async () => {
      await cancel(db, { ...actor, session: 'other' }, job, action);
      await cancel(db, user(3), job, action);
      assert.equal(await reserve(db, actor, next, action), null);
      await cancel(db, actor, job, action);
      assert.deepEqual(await reserve(db, actor, next, action), { ready: true, position: 0 });
      await cancel(db, actor, job, action);
      assert.equal(await reserve(db, actor, uuid(), action), null);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM ai_jobs WHERE phase='running'").first('n'), 1);
    });
    assert.equal(await reserve(db, actor, job, action), null);
    await execute(db, actor, next, action, () => 'next');
  }
  assert.deepEqual(await stats(), { started: 4, completed: 4 });
});

test('a cancel received before the first queue request prevents a late reservation', async () => {
  const actor = user(2), job = uuid();
  await cancel(db, actor, job, 'generate');
  assert.equal(await reserve(db, actor, job, 'generate'), null);
  assert.equal((await reserve(db, actor, uuid(), 'generate')).ready, true);
});
