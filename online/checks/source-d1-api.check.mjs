import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRemoteSchema, cloudflareD1 } from '../../scripts/source-sync/d1.mjs';
import { rollbackRepositories } from '../../scripts/source-sync/sync.mjs';

const target = { accountId: 'a'.repeat(32), databaseId: '11111111-2222-3333-4444-555555555555' };
const success = (results = []) => ({ success: true, results, meta: { rows_read: 3, rows_written: 1 } });
const envelope = (...result) => Response.json({ success: true, errors: [], result });
function transport(...replies) {
  const requests = [], waits = [];
  const db = cloudflareD1(target, 'trusted-fixture', {
    async request(url, options) {
      requests.push({ url, ...options });
      const response = replies.shift();
      if (response instanceof Error) throw response;
      return response;
    },
    sleep: async ms => waits.push(ms),
  });
  return { db, requests, waits };
}

test('one atomic HTTP batch preserves SQL bindings, row order and D1 counters', async () => {
  const { db, requests } = transport(envelope(success([{ id: 8 }]), success()));
  const value = '日文 申請 "quoted";\n\'';
  const insert = db.prepare('INSERT INTO t VALUES (?,?) RETURNING id').bind(8, value);
  const results = await db.batch([insert, db.prepare('UPDATE marker SET value=?').bind(null)]);
  assert.equal(results[0].results[0].id, 8);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.redirect, 'error');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers.Authorization, 'Bearer trusted-fixture');
  assert.equal(req.url, 'https://api.cloudflare.com/client/v4/accounts/' + target.accountId +
    '/d1/database/' + target.databaseId + '/query');
  assert.deepEqual(JSON.parse(req.body), { batch: [
    { sql: 'INSERT INTO t VALUES (?,?) RETURNING id', params: [8, value] },
    { sql: 'UPDATE marker SET value=?', params: [null] },
  ] });
  assert.deepEqual(db.usage, { requests: 1, statements: 2, rowsRead: 6, rowsWritten: 2, incomplete: false });
});

test('reads retry transient faults, honor bounded Retry-After and report missing usage', async () => {
  const rate = seconds => new Response('', { status: 429, headers: { 'Retry-After': String(seconds) } });
  const { db, waits } = transport(new Error('socket'), rate(2), envelope(success([{ ok: 1 }])));
  assert.deepEqual(await db.prepare('SELECT 1 AS ok').first(), { ok: 1 });
  assert.deepEqual(waits, [500, 2000]);
  assert.equal(db.usage.incomplete, true);
  const limited = transport(rate(60));
  await assert.rejects(limited.db.prepare('SELECT 1').all(), { code: 'D1_LIMIT' });
  assert.deepEqual(limited.waits, []);
  const outage = transport(...[1, 2, 3].map(() => new Response('gateway', { status: 502 })));
  await assert.rejects(outage.db.prepare('SELECT 1').all(), { code: 'D1_UNAVAILABLE' });
  assert.equal(outage.requests.length, 3);
});

test('unknown write outcomes and incomplete batch receipts never cause automatic replay', async () => {
  for (const reply of [new Error('private SQL'), new Response('bad gateway', { status: 502 }),
    new Response('not JSON'), envelope(success()), envelope(success(), { success: true })]) {
    const { db, requests } = transport(reply);
    await assert.rejects(db.batch([db.prepare('SELECT 1'), db.prepare('UPDATE t SET v=1')]), { code: 'D1_UNCERTAIN' });
    assert.equal(requests.length, 1);
    assert.equal(db.usage.incomplete, true);
  }
});

test('D1 diagnostics preserve conflict and corruption signals without exposing server details', async () => {
  for (const [status, reason, code] of [
    [403, 'denied', 'D1_AUTH'], [404, 'missing', 'D1_TARGET'], [400, 'CHECK constraint failed: ok', 'SOURCE_CONFLICT'],
    [400, 'SQLITE_CORRUPT', 'SOURCE_INDEX'], [400, 'malformed statement', 'D1_QUERY'], [200, 'operation failed', 'D1_QUERY'],
  ]) {
    const message = reason + ': private server detail';
    const body = status === 200 ? { success: true, result: [{ success: false, error: message }] }
      : { success: false, errors: [{ message }] };
    const { db } = transport(Response.json(body, { status }));
    await assert.rejects(db.prepare('UPDATE t SET v=?').bind('private').run(), { code, message: code });
  }
});

test('remote preflight never installs or repairs a missing schema', async () => {
  const { db, requests } = transport(envelope(success([{ name: 'source_projects' }])));
  await assert.rejects(checkRemoteSchema(db), { code: 'D1_SCHEMA' });
  assert.equal(requests.length, 1);
  assert.match(JSON.parse(requests[0].body).sql, /^SELECT /);
});

test('a failed status read after a confirmed rollback reports the completed write', async () => {
  const members = JSON.stringify([{ id: 'web', after: 'latest', before: 'prior', previousRelease: 'old' }]);
  let published = false, writes = 0;
  const db = cloudflareD1(target, 'trusted-fixture', {
    async request(_url, init) {
      const { sql, batch } = JSON.parse(init.body);
      if (batch) {
        writes++;
        published = true;
        return envelope(...batch.map(() => success()));
      }
      if (published) return new Response('', { status: 403 });
      if (sql.includes('SELECT revision')) return envelope(success([{ revision: 2 }]));
      if (sql.includes('source_releases')) return envelope(success([{ repo: 'web', build: 'latest', rules: 'v1', members }]));
      return envelope(success([{ ok: 1 }]));
    },
  });
  await assert.rejects(rollbackRepositories(db, 'demo', ['web']), { code: 'SOURCE_ROLLBACK_APPLIED' });
  assert.equal(writes, 1);
});
