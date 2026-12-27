import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { claimRun, createRun, endRun, readRun, saveRun, sweepRuns } from '../worker/investigation-store.js';

let mf, db;
before(async () => {
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    host: '127.0.0.1', cf: false, modules: true, script: 'export default {}',
    d1Databases: { DB: 'investigation-store' }, compatibilityDate: '2026-02-01',
  }), telemetry: { enabled: false } });
  db = await mf.getD1Database('DB');
  const sql = await readFile(new URL('../migrations/0010_investigations.sql', import.meta.url), 'utf8');
  await db.batch(sql.split('-- statement-breakpoint').map(part => db.prepare(part.trim())));
});
beforeEach(async () => { await db.prepare('DELETE FROM investigations').run(); });
after(async () => { await mf?.dispose(); });

const viewer = { actor: 'a', project: 'p', session: 'one' };
const other = { ...viewer, actor: 'b' };
const uuid = () => crypto.randomUUID();
const payload = () => ({ id: uuid(), hash: 'digest', data: { usage: { rounds: 0 }, text: '試験' } });
const step = (run, model = true) => ({ id: run.id, version: run.version, model, requestId: uuid() });
const start = () => createRun(db, viewer, payload());
const inspect = id => db.prepare('SELECT * FROM investigations WHERE id=?').bind(id).first();
const timeout = id => db.prepare('UPDATE investigations SET lease_until=unixepoch() WHERE id=?').bind(id).run();
const expire = id => db.prepare('UPDATE investigations SET expires=unixepoch() WHERE id=?').bind(id).run();
const result = { status: 'done', data: { usage: { rounds: 1 }, result: { summary: 'ready' } } };

test('a start is idempotent for its owner and digest, with one active run per actor', async () => {
  const body = payload();
  const [run, duplicate] = await Promise.all([createRun(db, viewer, body), createRun(db, viewer, body)]);
  assert.deepEqual(run, duplicate);
  assert.equal(run.status, 'ready');
  assert.equal(run.version, 0);
  assert.equal(run.expires - run.created, 1800);
  await assert.rejects(createRun(db, viewer, { ...body, hash: 'other' }), { status: 409 });
  await assert.rejects(createRun(db, { ...viewer, project: 'q' }, payload()), { status: 429 });
  for (const scope of [other, { ...viewer, project: 'q' }]) {
    assert.equal(await readRun(db, scope, run.id), null);
    assert.deepEqual(await claimRun(db, scope, step(run)), { claimed: false, run: null });
    assert.equal(await endRun(db, scope, run.id, 'cancel'), null);
    await assert.rejects(createRun(db, scope, body), { status: 429 });
  }
  assert.deepEqual(await readRun(db, { ...viewer, session: 'two' }, run.id), run);
  const competing = await Promise.allSettled([createRun(db, other, payload()), createRun(db, other, payload())]);
  assert.equal(competing.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(competing.find(r => r.status === 'rejected').reason.status, 429);
});

test('only one claim commits, late duplicate calls see the saved checkpoint, receipt survives until ack', async () => {
  const run = await start(), request = step(run);
  const claims = await Promise.all([request, request, step(run)].map(r => claimRun(db, viewer, r, run)));
  assert.equal(claims.filter(r => r.claimed).length, 1);
  const owner = claims.find(r => r.claimed).run;
  assert.equal(owner.data, run.data);
  for (const { run: r } of claims) assert.equal(r.status, 'running');
  const stored = await inspect(run.id);
  assert.ok(stored.lease && !JSON.stringify(owner).includes(stored.lease));
  assert.ok(stored.lease_until - run.created >= 210);
  assert.equal((await endRun(db, viewer, run.id, 'ack')).status, 'running');
  assert.equal(await saveRun(db, other, owner, result), null);
  const next = await saveRun(db, viewer, owner, { status: 'ready', data: { rounds: 1 } });
  assert.equal(next.version, 1);
  assert.deepEqual(await saveRun(db, viewer, owner, result), next);
  assert.deepEqual(await claimRun(db, viewer, request), { claimed: false, run: next });
  assert.equal((await claimRun(db, viewer, { ...step(next), requestId: owner.requestId })).claimed, false);
  const nextClaim = await claimRun(db, viewer, step(next));
  const done = await saveRun(db, viewer, nextClaim.run, result);
  assert.equal(done.status, 'done');
  assert.equal(done.version, 2);
  assert.deepEqual(await readRun(db, viewer, run.id), done);
  await start(); // A pending local save doesn't occupy the user's generation slot.
  const acked = await endRun(db, viewer, run.id, 'ack');
  assert.equal(acked.status, 'acked');
  assert.equal(acked.data, null);
  assert.equal((await inspect(run.id)).data, null);
  assert.deepEqual(await endRun(db, viewer, run.id, 'ack'), acked);
  assert.deepEqual(await saveRun(db, viewer, nextClaim.run, result), acked);
});

test('cancel invalidates every outstanding claim and a replay cannot resurrect deleted input', async () => {
  const body = payload(), original = await createRun(db, viewer, body);
  const { run } = await claimRun(db, viewer, step(original));
  const stopped = await endRun(db, viewer, run.id, 'cancel');
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.data, null);
  assert.deepEqual(await saveRun(db, viewer, run, result), stopped);
  assert.deepEqual(await createRun(db, viewer, body), stopped);
  assert.equal((await inspect(run.id)).data, null);
  assert.equal((await start()).status, 'ready');
});

test('an expired or uncertain provider call cannot be invisibly retried, even by the original claimant', async () => {
  const initial = await start();
  const req = step(initial);
  const { run } = await claimRun(db, viewer, req);
  await timeout(initial.id);
  const unknown = await readRun(db, viewer, run.id);
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(await saveRun(db, viewer, run, result), unknown);
  for (const retry of [req, step(unknown), { ...req, retry: true }, { ...step(unknown, false), retry: true }]) {
    assert.deepEqual(await claimRun(db, viewer, retry), { claimed: false, run: unknown });
  }
  const explicit = await claimRun(db, viewer, { ...step(unknown), retry: true }, unknown);
  assert.ok(explicit.claimed);
  assert.equal((await saveRun(db, viewer, run, result)).status, 'running');
  const recorded = await saveRun(db, viewer, explicit.run, { data: initial.data, status: 'unknown' });
  assert.equal(recorded.version, 1);
  assert.equal((await claimRun(db, viewer, step(recorded))).claimed, false);
  const retry = await claimRun(db, viewer, { ...step(recorded), retry: true });
  assert.ok(retry.claimed);
  assert.equal((await saveRun(db, viewer, retry.run, result)).status, 'done');
});

test('a safe tool may retry after timeout with the same request ID, guarded by a new lease', async () => {
  const initial = await start();
  const req = step(initial, false);
  const first = await claimRun(db, viewer, req);
  await timeout(initial.id);
  assert.equal((await readRun(db, viewer, initial.id)).status, 'ready');
  const retry = await claimRun(db, viewer, req);
  assert.ok(retry.claimed);
  assert.equal((await saveRun(db, viewer, first.run, result)).status, 'running');
  assert.equal((await saveRun(db, viewer, retry.run, result)).status, 'done');
});

test('read, replacement and sweep scrub expired content, and activity cannot extend the two-hour cap', async () => {
  const first = await start();
  await db.prepare('UPDATE investigations SET created=unixepoch()-6900, expires=unixepoch()+200 WHERE id=?')
    .bind(first.id).run();
  const { run } = await claimRun(db, viewer, step(first));
  assert.equal(run.expires, run.created + 7200);
  const updated = await saveRun(db, viewer, run, { status: 'ready', data: first.data });
  assert.equal(updated.expires, run.created + 7200);
  await expire(first.id);
  const stale = await readRun(db, viewer, first.id);
  assert.equal(stale.status, 'expired');
  assert.equal(stale.data, null);
  assert.equal((await inspect(first.id)).data, null);
  assert.equal((await claimRun(db, viewer, step(stale))).claimed, false);
  const second = await start();
  await expire(second.id);
  const third = await start();
  assert.equal((await inspect(second.id)).data, null);
  const { run: running } = await claimRun(db, viewer, step(third));
  await expire(third.id);
  await db.prepare('UPDATE investigations SET expires=unixepoch()-86401 WHERE id=?').bind(first.id).run();
  await sweepRuns(db);
  assert.equal(await inspect(first.id), null);
  assert.equal((await inspect(third.id)).data, null);
  assert.equal((await saveRun(db, viewer, running, result)).status, 'expired');
});

test('invalid IDs and oversized JSON fail closed, choose and failed release the slot', async () => {
  await assert.rejects(createRun(db, viewer, { ...payload(), id: 'bad' }), { status: 400 });
  await assert.rejects(createRun(db, viewer, { ...payload(), data: { large: '字'.repeat(600001) } }), { status: 413 });
  for (const status of ['choose', 'failed']) {
    const initial = await start();
    await assert.rejects(claimRun(db, viewer, { ...step(initial), version: -1 }), { status: 400 });
    const { run } = await claimRun(db, viewer, step(initial));
    await assert.rejects(saveRun(db, viewer, run, { status: 'acked', data: {} }), { status: 400 });
    const saved = await saveRun(db, viewer, run, { status, data: { message: 'safe' } });
    assert.equal(saved.status, status);
    assert.equal((await claimRun(db, viewer, step(saved))).claimed, false);
  }
});

// Count bytes at the D1 boundary. A projection in JS after a full SELECT or
// an UPDATE that binds the whole checkpoint would both be caught here.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
function measure(store) {
  const size = { sent: 0, received: 0 };
  return {
    size,
    prepare(sql) {
      const query = store.prepare(sql);
      return { bind(...args) {
        size.sent += bytes(args);
        const bound = query.bind(...args);
        return { async first() {
          const row = await bound.first();
          size.received += bytes(row);
          return row;
        } };
      } };
    },
  };
}

function largeTurn(history) {
  return {
    token: 'p4:pin', selected: [{ id: 'web' }], allowed: [{ id: 'web' }], pending: [], usage: { tools: 0 },
    state: {
      input: { request: '調査'.repeat(18_000) }, history,
      calls: ['one', 'two', 'three'].map(query => ({ name: 'search_code', input: { query } })),
      callIds: ['a', 'b', 'c'],
    },
  };
}

test('large tool steps retain input and history in D1 through competing claims and partial results', async t => {
  const history = Array.from({ length: 24 }, (_, i) => ({
    role: 'tool', tool_call_id: 'old' + i, content: JSON.stringify({ text: '資料'.repeat(2000) + '\n"📝"' }),
  }));
  const data = largeTurn(history);
  const { id } = await createRun(db, viewer, { ...payload(), data });
  const small = measure(db);
  const partial = data.state.callIds.map(name => ({ items: [{ repository: 'web', path: 'src/' + name + '.ts' }] }));
  const tail = [{ role: 'assistant', content: null, tool_calls: data.state.calls },
    ...partial.map((item, i) => ({ role: 'tool', tool_call_id: data.state.callIds[i], content: JSON.stringify(item) }))];
  for (let i = 0; i < partial.length; i++) {
    for (const op of ['status', 'start', 'ack', 'cancel']) {
      const status = await readRun(small, viewer, id, op);
      assert.deepEqual(status.data, { token: data.token, selected: data.selected, usage: { tools: i } });
    }
    const current = await readRun(small, viewer, id, 'step');
    assert.equal(current.data.state.input, undefined);
    assert.deepEqual(current.data.state.history, []);
    assert.deepEqual(current.data.pending, partial.slice(0, i));
    const req = step(current, false);
    const claims = await Promise.all([req, req].map(r => claimRun(small, viewer, r, current)));
    assert.equal(claims.filter(c => c.claimed).length, 1);
    const owner = claims.find(c => c.claimed).run;
    const duplicate = claims.find(c => !c.claimed).run;
    assert.equal(duplicate.status, 'running');
    assert.equal(duplicate.data.state, undefined);
    assert.deepEqual((await readRun(small, viewer, id, 'step')).data, duplicate.data);
    owner.data.pending.push(partial[i]);
    owner.data.usage.tools++;
    if (i === partial.length - 1) {
      owner.data.state.history.push(...tail);
      owner.data.state.calls = [];
      delete owner.data.state.callIds;
      owner.data.pending = [];
    }
    const saved = await saveRun(small, viewer, owner, { status: 'ready', data: owner.data });
    assert.equal(saved.version, i + 1);
    const replay = await claimRun(small, viewer, req, current);
    assert.equal(replay.claimed, false);
    assert.equal(replay.run.version, saved.version);
    assert.equal(replay.run.data.state, undefined);
  }
  // Only the next model read materializes the original input and the combined transcript.
  const next = await readRun(db, viewer, id, 'step');
  assert.deepEqual(next.data.state.input, data.state.input);
  assert.deepEqual(next.data.state.history, [...history, ...tail]);
  assert.deepEqual(next.data.pending, []);
  const claim = await claimRun(small, viewer, step(next), next);
  assert.equal(claim.claimed, true);
  claim.run.data.state.calls = data.state.calls;
  await saveRun(small, viewer, claim.run, { status: 'ready', data: claim.run.data });
  assert.deepEqual((await readRun(db, viewer, id)).data.state.history, [...history, ...tail]);
  t.diagnostic(`bytes: checkpoint=${bytes(data)}, cumulative bindings=${small.size.sent}, projected rows=${small.size.received}`);
  assert.ok(small.size.sent < bytes(data) / 10);
  assert.ok(small.size.received < bytes(data) / 10);
});

test('the UTF-8 checkpoint cap includes retained history and permits safe failure after rejected append', async () => {
  const data = largeTurn(Array.from({ length: 100 }, () => ({ role: 'tool', content: '調'.repeat(5960) })));
  data.state.input = { request: 'test' };
  const before = bytes(data);
  assert.ok(before < 1_800_000);
  const { id } = await createRun(db, viewer, { ...payload(), data });
  const projected = await readRun(db, viewer, id, 'step');
  const { run } = await claimRun(db, viewer, step(projected, false), projected);
  const extra = { role: 'tool', content: '追'.repeat(5500) };
  run.data.state.history.push(extra);
  run.data.state.calls = [];
  assert.ok(bytes(run.data) < 20_000 && before + bytes(extra) > 1_800_000);
  await assert.rejects(saveRun(db, viewer, run, { status: 'ready', data: run.data }), { status: 413 });
  const unchanged = await db.prepare(`SELECT status, version, length(CAST(data AS BLOB)) AS size
      FROM investigations WHERE id=?`).bind(id).first();
  assert.deepEqual(unchanged, { status: 'running', version: 0, size: before });
  const safe = { usage: run.data.usage, limited: true };
  const failed = await saveRun(db, viewer, run, { status: 'failed', data: safe });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.version, 1);
  assert.deepEqual(JSON.parse((await inspect(id)).data), safe);
  assert.equal((await start()).status, 'ready');
});
