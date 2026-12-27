import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fixture, origin, backlog } from './fixture.mjs';

let f, cookie, headers, project;
const base = '/api/projects/alpha/';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const file = (name, bytes = png) => ({ name, size: bytes.length, type: 'image/png',
  digest: createHash('sha256').update(bytes).digest('hex') });
const draft = (patch = {}) => ({ rootId: randomUUID(), input: { summary: '测试标题', description: '正文见说明。',
  typeId: 1, categoryId: 5, assigneeId: 1, notifiedUserIds: [1], startDate: '2026-12-23', dueDate: '',
  format: 'markdown', attachments: [], ...patch } });
const post = (action, body, options = {}) => f.request((options.base || base) + action, options.cookie ?? cookie, {
  method: 'POST', headers: { ...headers, ...options.headers }, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
});
function upload(token, index = 0, name = '原图.png', bytes = png, options = {}) {
  return post('upload', bytes, { ...options, headers: {
    'Content-Type': 'application/octet-stream', 'X-Ticket-Preview': token, 'X-Ticket-Index': String(index),
    'X-Ticket-Filename': encodeURIComponent(name), ...options.headers,
  } });
}
async function json(response, status = 200) {
  const res = await response;
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data).slice(0, 300));
  assert.match(res.headers.get('cache-control'), /no-store/);
  return data;
}
async function preview(input = draft()) {
  const result = await json(post('preview', input));
  assert.equal(result.state, 'preview');
  return { ...input, token: result.token, confirm: true };
}
const calls = kind => f.provider.calls.filter(name => name === kind).length;
const get = token => f.db.prepare('SELECT * FROM submissions WHERE token=?').bind(token).first();

before(async () => {
  f = await fixture({ create: true });
  cookie = await f.login();
  const session = await json(f.request('/api/session', cookie));
  assert.equal(session.capabilities.create, true);
  project = f.provider.users.get(1).projects[0];
  headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Ticket-Action': 'draft',
    'X-Ticket-Partition': session.partition };
});
beforeEach(() => {
  f.provider.calls.length = 0;
  f.provider.overrides.clear();
  project.textFormattingRule = 'markdown';
});
after(async () => f?.mf.dispose());

test('only the authorized project, viewer and active session can use the preview or its uploads', async () => {
  const data = draft({ attachments: [file('原图.png')] });
  for (const op of ['create', 'preview', 'status', 'reconcile', 'upload']) {
    assert.equal((await f.request(base + op, cookie)).status, 405);
    await json(post(op, data, { headers: { Origin: 'https://elsewhere.test' } }), 403);
  }
  await json(post('preview', data, { cookie: '' }), 401);
  await json(post('preview', data, { headers: { 'X-Ticket-Partition': 'other' } }), 409);
  await json(post('preview', data, { cookie: await f.login(2) }), 403);
  const ticket = await preview(data);
  const other = await f.login();
  for (const options of [{ cookie: other }, { base: '/api/projects/beta/' }]) {
    await json(upload(ticket.token, 0, '原图.png', png, options), 422);
    await json(post('create', ticket, options), 422);
  }
  await json(post('upload', {}), 403);
  await json(upload(ticket.token, 0, '原图.png', png, { headers: { 'Content-Encoding': 'gzip' } }), 403);
  await f.db.prepare('UPDATE submissions SET expires=unixepoch() WHERE token=?').bind(ticket.token).run();
  assert.equal((await json(upload(ticket.token), 422)).code, 'PREVIEW_EXPIRED');
  const rejection = await json(post('create', ticket), 422);
  assert.equal(rejection.code, 'PREVIEW_EXPIRED');
  assert.equal(rejection.outcome, 'not_sent');
  assert.equal(calls('upload') + calls('create'), 0);
});

test('preview is read-only in Backlog, binds the final fields and refuses forged attachment IDs', async () => {
  const original = draft();
  const { content, token, expires } = await json(post('preview', original));
  assert.equal(content.summary, '【导出】测试标题');
  assert.equal(content.priorityId, 3);
  assert.equal(content.assignee, '测试成员');
  assert.ok(expires > Date.now());
  assert.doesNotMatch(JSON.stringify(await get(token)), /测试标题|正文见说明|测试成员|fixture-access/);
  const request = { ...original, token, confirm: true };
  for (const patch of [{ confirm: false }, { attachmentIds: [7] }, { input: { ...original.input, summary: '改标题' } },
    { input: { ...original.input, assigneeId: null } }, { input: { ...original.input, notifiedUserIds: [] } }]) {
    await json(post('create', { ...request, ...patch }), 422);
  }
  project.textFormattingRule = 'backlog';
  await json(post('create', request), 422);
  project.textFormattingRule = 'markdown';
  f.provider.overrides.set('priorities', () => Response.json([{ id: 8, name: 'Normal' }]));
  await json(post('create', request), 422);
  f.provider.overrides.clear();
  await preview(original);
  await json(post('create', request), 422);
  assert.equal(calls('upload') + calls('create') + f.provider.modelCalls.length, 0);
});

test('upload integrity, strict order, resumable progress and double submit send one exact form', async () => {
  const names = ['原图.png', '次图.png', '3.png', '4.png', '5.png'];
  const attempt = await preview(draft({ attachments: names.map(name => file(name)) }));
  const { token, rootId } = attempt;
  const ids = [];
  f.provider.overrides.set('upload', async req => {
    const actual = (await req.formData()).get('file');
    assert.equal(actual.name, names[ids.length]);
    assert.deepEqual(Buffer.from(await actual.arrayBuffer()), png);
    ids.push(String(12 + ids.length));
    return Response.json({ id: Number(ids.at(-1)), size: actual.size, name: actual.name });
  });
  f.provider.overrides.set('create', async req => {
    const fields = new URLSearchParams(await req.text());
    assert.deepEqual(fields.getAll('attachmentId[]'), ids);
    assert.equal(fields.get('summary'), '【导出】测试标题');
    assert.deepEqual(fields.getAll('notifiedUserId[]'), ['1']);
    assert.equal(fields.get('categoryId[]'), '5');
    return Response.json({ id: 77, issueKey: 'A-77', projectId: 101 }, { status: 201 });
  });
  await json(upload(token, 1, names[1]), 422);
  await json(upload(token, 0, names[1]), 422);
  await json(upload(token, 0, names[0], Buffer.concat([png, Buffer.from('changed')])), 422);
  await json(post('create', attempt), 422);
  assert.equal(calls('upload') + calls('create'), 0);
  for (const [index, name] of names.entries()) {
    assert.equal((await json(upload(token, index, name))).uploaded, index + 1);
    assert.equal((await json(post('status', { rootId, token }))).uploaded, index + 1);
  }
  await json(upload(token));
  assert.equal(calls('upload'), names.length);
  assert.doesNotMatch(JSON.stringify(await get(token)), /\\.png|原图|正文见说明|fixture-access/);
  const responses = await Promise.all([1, 2, 3].map(() => json(post('create', attempt))));
  assert.ok(responses.every(r => ['pending', 'created'].includes(r.state)));
  const success = { state: 'created', key: 'A-77', url: backlog + '/view/A-77' };
  assert.deepEqual(await json(post('create', attempt)), success);
  assert.deepEqual(await json(post('preview', draftWithRoot(rootId))), success);
  assert.deepEqual(await json(post('status', { rootId }, { cookie: await f.login() })), success);
  assert.equal(calls('create'), 1);
  const saved = await get(token);
  assert.equal(saved.uploads, null);
  assert.equal(saved.session, null);
  assert.ok(saved.cleanup > Date.now() / 1000);
});
function draftWithRoot(rootId) { return { ...draft(), rootId }; }

test('server enforces the 10 MiB binary boundary on the actual stream', async () => {
  const bytes = Buffer.alloc(10 * 1024 * 1024);
  png.copy(bytes);
  const { token } = await preview(draft({ attachments: [file('原图.png', bytes)] }));
  await json(upload(token, 0, '原图.png', Buffer.concat([bytes, Buffer.of(1)])), 413);
  assert.equal((await json(upload(token, 0, '原图.png', bytes))).uploaded, 1);
  assert.equal(calls('upload'), 1);
  assert.equal(calls('create'), 0);
});

test('authorization revoked between live metadata and SQL claim stops the write', async () => {
  const ticket = await preview();
  f.provider.overrides.set('priorities', async () => {
    await f.db.prepare("UPDATE grants SET enabled=0 WHERE project_id='alpha'").run();
    return Response.json([{ id: 3, name: 'Normal' }]);
  });
  try {
    await json(post('create', ticket), 422);
    await json(post('preview', draft()), 403);
    assert.equal(calls('create'), 0);
  } finally {
    await f.db.prepare("UPDATE grants SET enabled=1 WHERE project_id='alpha'").run();
  }
});

test('status cannot inadvertently release a sending request, explicit abandonment cancels a late create', async () => {
  const ticket = await preview();
  const { rootId, token } = ticket;
  const status = { rootId, token, abandon: true };
  assert.equal((await json(post('status', status))).state, 'idle');
  await json(post('create', ticket), 422);
  assert.equal(calls('create'), 0);
  await json(post('status', { ...status, rootId: randomUUID() }), 422);
  const current = await preview(draftWithRoot(rootId));
  let done, began;
  const started = new Promise(resolve => { began = resolve; });
  const signal = new Promise(resolve => { done = resolve; });
  f.provider.overrides.set('create', async () => {
    began();
    await signal;
    return Response.json({ id: 71, issueKey: 'A-71', projectId: 101 }, { status: 201 });
  });
  const delayed = post('create', current);
  await started;
  try {
    await json(post('status', { ...status, token: current.token, release: true }), 422);
    await json(post('status', { rootId, token: current.token, acknowledge: true }), 422);
    assert.equal((await get(current.token)).phase, 'sending');
    const read = await json(post('status', { ...status, token: current.token, abandon: true }));
    assert.equal(read.state, 'pending');
    assert.equal(read.recovered, undefined);
    assert.equal((await json(post('preview', draftWithRoot(rootId)))).state, 'pending');
  } finally { done(); }
  assert.equal((await json(delayed)).key, 'A-71');
  assert.equal(calls('create'), 1);
});

test('known rejection requires another preview; ambiguous errors and receipt failures never release the root', async () => {
  const ticket = await preview();
  f.provider.overrides.set('create', () => new Response(null, { status: 400 }));
  for (let i = 0; i < 2; i++) assert.equal((await json(post('create', ticket))).state, 'rejected');
  assert.equal(calls('create'), 1);
  f.provider.overrides.clear();
  const next = await preview(draftWithRoot(ticket.rootId));
  assert.notEqual(next.token, ticket.token);
  assert.equal((await json(post('create', next))).state, 'created');
  for (const [status, data] of [[408], [503], [201, { projectId: 102, issueKey: 'B-6' }], [201, { projectId: 101, issueKey: 'A-6' }]]) {
    const attempt = await preview();
    const before = calls('create');
    f.provider.overrides.set('create', () => data ? Response.json(data, { status }) : new Response(null, { status }));
    const pending = await json(post('create', attempt));
    assert.equal(pending.state, 'pending');
    await json(post('status', { rootId: attempt.rootId, token: attempt.token, release: true, abandon: true }), 422);
    await json(post('status', { rootId: attempt.rootId, token: attempt.token, acknowledge: true }), 422);
    assert.equal(pending.recovered, undefined);
    assert.equal(pending.key, data?.projectId === 101 ? 'A-6' : undefined);
    assert.deepEqual(await json(post('create', attempt)), pending);
    assert.deepEqual(await json(post('preview', draftWithRoot(attempt.rootId))), pending);
    assert.equal(calls('create'), before + 1);
    assert.equal((await get(attempt.token)).cleanup, null);
  }
  f.provider.overrides.clear();
  const attempt = await preview();
  await f.db.prepare(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF phase ON submissions
    WHEN NEW.phase='created' BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END;`).run();
  try {
    const before = calls('create');
    const result = await json(post('create', attempt));
    assert.equal(result.state, 'pending');
    assert.equal(result.url, backlog + '/view/A-77');
    assert.equal((await json(post('create', attempt))).state, 'pending');
    assert.equal(calls('create'), before + 1);
  } finally { await f.db.prepare('DROP TRIGGER fail_receipt').run(); }
});

test('a missing receipt can restore only a pending lock; live attempts and other owners are not overwritten', async () => {
  const ticket = await preview();
  const { token, rootId } = ticket;
  const original = await get(token);
  const recovery = { at: Date.now(), checks: JSON.parse(original.checks) };
  const request = { rootId, token, abandon: true, recovery, restore: true };
  assert.equal((await json(post('create', ticket))).state, 'created');
  assert.equal((await json(post('status', request))).state, 'created');
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE token=?').bind(token).run();
  await preview();
  assert.equal(await get(token), null);
  await json(post('status', { ...request, recovery: { ...recovery, checks: ['invalid'] } }), 422);
  await json(post('status', { ...request, abandon: false }), 422);
  await json(post('status', request, { cookie: await f.login(2) }), 403);
  assert.equal(await get(token), null);

  const challenge = await json(post('status', request));
  assert.equal(challenge.state, 'verify');
  const restore = { ...request, restore: challenge.grant };
  for (const patch of [{ token: randomUUID() }, { rootId: randomUUID() },
    { recovery: { ...recovery, at: recovery.at + 1 } }, { restore: 'invalid' }]) {
    await json(post('status', { ...restore, ...patch }), 422);
  }
  await json(post('status', restore, { cookie: await f.login() }), 422);
  assert.equal(await get(token), null);
  const responses = await Promise.all([json(post('status', restore)), json(post('status', restore))]);
  assert.ok(responses.every(r => r.state === 'pending'));
  assert.ok(responses.every(r => r.recovered));
  assert.equal((await json(post('status', { rootId }))).recovered, true);
  assert.equal((await json(post('status', request, { cookie: await f.login() }))).recovered, true);
  const restored = await get(token);
  assert.equal(restored.checks, original.checks);
  assert.equal(restored.phase, 'pending');
  assert.equal(restored.cleanup, null);
  assert.equal(restored.issue_key, null);
  assert.equal(restored.session, null);
  assert.equal((await json(post('preview', draftWithRoot(rootId)))).state, 'pending');
  assert.equal((await json(post('create', ticket))).state, 'pending');
  assert.equal(calls('create'), 1);

  const stale = await preview();
  const current = await preview(draftWithRoot(stale.rootId));
  const abandon = { ...request, rootId: stale.rootId, token: stale.token };
  assert.equal((await json(post('status', abandon))).state, 'idle');
  await json(post('status', { ...abandon, token: randomUUID() }), 422);
  assert.equal((await get(current.token)).phase, 'preview');
  assert.equal((await json(post('create', current))).state, 'created');
  assert.equal((await json(post('status', abandon))).state, 'created');
});

test('only confirmed previews retain proof across replacement or expiry, with a grace period for old clients', async () => {
  const data = draft();
  const { rootId } = data;
  const current = async () => (await json(post('preview', { ...data, reserveBeforeCreate: true }))).token;
  const outcome = token => f.db.prepare('SELECT rejected, cleanup FROM submission_not_created WHERE token=?').bind(token).first();
  const stale = await current();
  const token = await current();
  assert.equal(await outcome(stale), null);
  await json(post('create', { ...data, token, confirm: true }), 422);
  const reserve = { rootId, token, reserve: true };
  await json(post('status', { ...reserve, token: stale }), 422);
  await json(post('status', { ...reserve, rootId: randomUUID() }), 422);
  await json(post('status', reserve, { cookie: await f.login() }), 422);
  await json(post('status', { ...reserve, abandon: true }), 422);
  assert.equal((await get(token)).confirmed, 0);
  assert.equal((await json(post('status', reserve))).state, 'reserved');
  const replacement = await current();
  assert.deepEqual(await outcome(token), { rejected: 0, cleanup: null });
  assert.equal((await get(replacement)).confirmed, 0);
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE token=?').bind(replacement).run();
  const next = await current();
  assert.equal(await get(replacement), null);
  assert.equal(await outcome(replacement), null);
  await json(post('status', { ...reserve, token: next }));
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE token=?').bind(next).run();
  const legacy = await preview(data);
  assert.deepEqual(await outcome(next), { rejected: 0, cleanup: null });
  await current();
  assert.ok((await outcome(legacy.token)).cleanup > Date.now() / 1000);
  await f.db.prepare('UPDATE submission_not_created SET cleanup=unixepoch()-1 WHERE token=?').bind(legacy.token).run();
  const worker = await f.mf.getWorker('engine');
  assert.equal((await worker.scheduled({ cron: '*/15 * * * *' })).outcome, 'ok');
  assert.equal(await outcome(legacy.token), null);
  await json(post('status', { rootId, token: legacy.token, abandon: true }), 422);
  for (const confirmed of [token, next]) {
    assert.equal((await json(post('status', { rootId, token: confirmed, abandon: true }))).state, 'idle');
  }
  assert.equal(calls('create'), 0);
});

test('cancelling preparation invalidates a delayed reservation and cannot affect another preview or a completed send', async () => {
  const data = draft(), { rootId } = data;
  const current = async () => (await json(post('preview', { ...data, reserveBeforeCreate: true }))).token;
  for (const reserved of [false, true]) {
    const token = await current();
    const reserve = { rootId, token, reserve: true };
    const release = { rootId, token, release: true };
    if (reserved) await json(post('status', reserve));
    await json(post('status', { ...release, token: randomUUID() }), 422);
    await json(post('status', release, { cookie: await f.login() }), 422);
    assert.equal((await get(token)).confirmed, Number(reserved));
    assert.equal((await json(post('status', release))).state, 'released');
    await json(post('status', reserve), 422);
    await json(post('create', { ...data, token, confirm: true }), 422);
    const next = await current();
    await json(post('status', release), 422);
    assert.equal((await get(next)).phase, 'preview');
    assert.equal(await f.db.prepare('SELECT 1 FROM submission_not_created WHERE token=?').bind(token).first(), null);
  }
  assert.equal(calls('create'), 0);
  const token = await current();
  await json(post('status', { rootId, token, reserve: true }));
  await json(post('create', { ...data, token, confirm: true }));
  await json(post('status', { rootId, token, release: true }), 422);
  await json(post('status', { rootId, token, release: true, abandon: true }), 422);
  assert.equal((await get(token)).phase, 'created');
  assert.equal(calls('create'), 1);
});

test('a v4 cancellation cannot release a swept successful send or an unknown attempt', async () => {
  const data = draft(), { rootId } = data;
  const { token } = await json(post('preview', { ...data, reserveBeforeCreate: true }));
  const release = { rootId, token, release: true, abandon: true };
  await json(post('status', { rootId, token, reserve: true }));
  assert.equal((await json(post('create', { ...data, token, confirm: true }))).state, 'created');
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(token).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  assert.equal(await get(token), null);
  await json(post('status', release), 422);
  await json(post('status', { ...release, token: randomUUID() }), 422);
  const current = await json(post('preview', { ...data, reserveBeforeCreate: true }));
  await json(post('status', release), 422);
  assert.equal((await get(current.token)).phase, 'preview');
  assert.equal((await json(post('status', { ...release, token: current.token }))).state, 'released');
  assert.equal(calls('create'), 1);
});

test('durable cancellation can retry across login, a lost response and replacement of an unsent preview', async () => {
  const data = draft(), { rootId } = data;
  const current = async () => (await json(post('preview', { ...data, reserveBeforeCreate: true }))).token;
  const reserve = token => json(post('status', { rootId, token, reserve: true }));
  const release = token => ({ rootId, token, release: true, abandon: true, preparationOnly: true });
  const first = await current();
  await reserve(first);
  await json(post('status', release(first), { cookie: await f.login(2) }), 403);
  const login = { cookie: await f.login() };
  for (let i = 0; i < 2; i++) assert.equal((await json(post('status', release(first), login))).state, 'released');
  assert.equal((await get(first)).phase, 'cancelled');
  await json(post('create', { ...data, token: first, confirm: true }), 422);
  const second = await current();
  await reserve(second);
  const replacement = await current();
  await reserve(replacement);
  const proof = () => f.db.prepare('SELECT rejected FROM submission_not_created WHERE token=?').bind(second).first();
  assert.deepEqual(await proof(), { rejected: 0 });
  await json(post('status', { ...release(second), rootId: randomUUID() }));
  assert.deepEqual(await proof(), { rejected: 0 });
  await json(post('status', release(second), login));
  assert.equal(await proof(), null);
  assert.equal((await get(replacement)).confirmed, 1);
  assert.equal((await get(replacement)).phase, 'preview');
  f.provider.overrides.set('create', () => new Response(null, { status: 400 }));
  assert.equal((await json(post('create', { ...data, token: replacement, confirm: true }))).state, 'rejected');
  await current();
  await json(post('status', release(replacement)), 422);
  assert.equal((await json(post('status', { rootId, token: replacement, abandon: true }))).state, 'rejected');
  assert.equal(calls('create'), 1);
});

test('negative receipt acknowledgement is scoped, retryable and never retires a replacement or a successful send', async () => {
  const data = draft(), { rootId } = data;
  const start = async () => {
    const { token } = await json(post('preview', { ...data, reserveBeforeCreate: true }));
    await json(post('status', { rootId, token, reserve: true }));
    return token;
  };
  const ack = token => ({ rootId, token, acknowledge: true });
  const proof = token => f.db.prepare('SELECT rejected,cleanup FROM submission_not_created WHERE token=?').bind(token).first();
  const first = await start();
  await json(post('create', { ...data, input: { ...data.input, summary: '更改' }, token: first, confirm: true }), 422);
  await json(post('status', { ...ack(first), abandon: true }), 422);
  await json(post('status', ack(first), { cookie: await f.login(2) }), 403);
  await json(post('status', { ...ack(first), rootId: randomUUID() }));
  assert.equal((await get(first)).confirmed, 1);
  // If creation failed validation but the browser missed the response, the
  // exact proof is needed even after a second tab replaces the preview.
  const second = await start();
  assert.deepEqual(await proof(first), { rejected: 0, cleanup: null });
  const login = { cookie: await f.login() };
  for (let i = 0; i < 2; i++) assert.equal((await json(post('status', ack(first), login))).state, 'acknowledged');
  assert.ok((await proof(first)).cleanup > Date.now() / 1000);
  assert.equal((await get(second)).confirmed, 1);
  f.provider.overrides.set('create', () => new Response(null, { status: 400 }));
  assert.equal((await json(post('create', { ...data, token: second, confirm: true }))).state, 'rejected');
  await json(post('status', ack(second)));
  const third = await start();
  assert.equal(await proof(second), null);
  await json(post('status', ack(third)));
  await json(post('create', { ...data, token: third, confirm: true }), 422);
  const last = await start();
  assert.equal(await proof(third), null);
  f.provider.overrides.clear();
  assert.equal((await json(post('create', { ...data, token: last, confirm: true }))).state, 'created');
  await json(post('status', ack(last)), 422);
  assert.equal((await get(last)).phase, 'created');
  assert.equal(calls('create'), 2);
});

test('a delayed recovery cannot revive an acknowledged attempt, and a late create cannot pin its proof again', async () => {
  const data = draft(), { rootId } = data;
  const { token } = await json(post('preview', { ...data, reserveBeforeCreate: true }));
  await json(post('status', { rootId, token, reserve: true }));
  const recovery = { at: Date.now(), checks: JSON.parse((await get(token)).checks) };
  const request = { rootId, token, abandon: true, recovery };
  const ack = { rootId, token, acknowledge: true };
  const proof = () => f.db.prepare('SELECT acknowledged,cleanup FROM submission_not_created WHERE token=?').bind(token).first();
  const worker = await f.mf.getWorker('engine');
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(token).run();
  await worker.scheduled({ cron: '*/15 * * * *' });
  assert.equal((await json(post('status', request))).state, 'idle');
  assert.deepEqual(await proof(), { acknowledged: 0, cleanup: null });
  await json(post('status', ack));
  const retired = await proof();
  assert.equal(retired.acknowledged, 1);
  assert.ok(retired.cleanup > Date.now() / 1000);
  await json(post('create', { ...data, token, confirm: true }), 422);
  assert.equal((await json(post('status', request))).state, 'idle');
  assert.equal(await get(token), null);
  await json(post('status', ack));
  assert.deepEqual(await proof(), retired);
  await f.db.prepare('UPDATE submission_not_created SET cleanup=0 WHERE token=?').bind(token).run();
  await worker.scheduled({ cron: '*/15 * * * *' });
  assert.equal(await proof(), null);
  // A v3/v4 tab may miss the release broadcast and outlive both sweeps.
  await json(post('status', request), 422);
  await json(post('status', { ...request, checkedAt: Date.now() - 86400000 }), 422);
  await json(post('status', { ...request, checkedAt: Date.now() }), 422);
  assert.equal(await get(token), null);
  assert.equal(calls('create'), 0);
});

test('legacy inspection binds only the matching rejection, otherwise keeps manual recovery separate from a send', async () => {
  const ticket = await preview();
  const { token, rootId } = ticket;
  f.provider.overrides.set('create', () => new Response(null, { status: 400 }));
  assert.equal((await json(post('create', ticket))).state, 'rejected');
  const at = (await get(token)).started * 1000;
  const inspect = value => json(post('status', { rootId, inspect: true, at: value }));
  assert.deepEqual(await inspect(at + 1000), { state: 'idle' });
  assert.deepEqual(await inspect(at), { state: 'rejected', token });
  const stale = { rootId, token, abandon: true, checkedAt: Date.now() - 86400000, recovery: { at, checks: null } };
  assert.equal((await json(post('status', stale))).state, 'rejected');
  await json(post('status', { rootId, token, acknowledge: true }));
  assert.deepEqual(await inspect(at), { state: 'rejected', token });
  assert.equal((await json(post('status', stale))).state, 'idle');
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(token).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  assert.deepEqual(await inspect(at), { state: 'idle' });
  const manual = { rootId, token: randomUUID(), abandon: true, restore: true, recovery: { at, checks: null } };
  const { grant } = await json(post('status', manual));
  const restored = await json(post('status', { ...manual, restore: grant }));
  assert.equal(restored.recovered, true);
  assert.equal((await inspect(at)).token, manual.token);
  await json(post('status', stale), 422);
  assert.equal((await get(manual.token)).checks, '[null,null,null]');
  assert.equal((await json(post('create', { ...ticket, token: manual.token }))).state, 'pending');
  assert.equal(calls('create'), 1);
});

test('a tokenless legacy claim can be checked beside a replacement preview, without using or cancelling that preview', async () => {
  const data = draft(), { rootId } = data;
  const next = () => json(post('preview', { ...data, reserveBeforeCreate: true }));
  const current = await next();
  const token = randomUUID();
  const inspect = () => json(post('status', { rootId, token, abandon: true, restore: true,
    recovery: { at: Date.now(), checks: null } }));
  const result = await inspect();
  assert.equal(result.state, 'pending');
  assert.ok(result.manual);
  const created = new Date().toISOString();
  const item = { id: 9, projectId: 101, issueKey: 'A-9', summary: '旧票', description: '原文',
    created, updated: created, attachments: [], createdUser: { id: 1, name: '测试成员' } };
  f.provider.overrides.set('sources', () => Response.json(item));
  f.provider.overrides.set('search', () => Response.json([item]));
  const read = { rootId, token, manual: result.manual, key: item.issueKey };
  await json(post('reconcile', { ...read, token: randomUUID() }), 422);
  await json(post('reconcile', { ...read, manual: 'invalid' }), 422);
  await json(post('reconcile', read, { cookie: await f.login() }), 422);
  assert.equal((await json(post('reconcile', { rootId, token, manual: result.manual, keyword: '旧票' }))).issues.length, 1);
  const { proof, matches } = await json(post('reconcile', read));
  assert.deepEqual([matches.summary, matches.description, matches.attachments], [null, null, null]);
  assert.equal((await get(current.token)).phase, 'preview');
  const replacement = await next();
  await json(post('reconcile', { ...read, proof, confirm: true }), 422);
  assert.equal((await get(replacement.token)).phase, 'preview');
  const updated = { ...read, manual: (await inspect()).manual };
  const candidate = await json(post('reconcile', updated));
  const linked = await json(post('reconcile', { ...updated, proof: candidate.proof, confirm: true }));
  assert.equal(linked.key, item.issueKey);
  assert.equal((await get(token)).phase, 'created');
  await json(post('status', { rootId, token: replacement.token, reserve: true }), 422);
  assert.equal(calls('create'), 0);
});

test('upgrade protects existing legacy attempts but not unconfirmed modern previews', async () => {
  const old = await preview();
  const replacement = await preview(draftWithRoot(old.rootId));
  const modern = await json(post('preview', { ...draft(), reserveBeforeCreate: true }));
  const proof = token => f.db.prepare('SELECT cleanup FROM submission_not_created WHERE token=?').bind(token).first();
  assert.ok((await proof(old.token)).cleanup);
  assert.equal((await get(replacement.token)).confirmed, null);
  // Reproduce an upgrade with data already present in the 0019 tables.
  const sql = await readFile(new URL('../migrations/0020_legacy_claims.sql', import.meta.url), 'utf8');
  await f.db.batch(sql.split('-- statement-breakpoint').map(part => f.db.prepare(part)));
  assert.deepEqual(await proof(old.token), { cleanup: null });
  assert.equal((await get(replacement.token)).confirmed, 1);
  assert.equal((await get(modern.token)).confirmed, 0);
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token IN (?,?)').bind(replacement.token, modern.token).run();
  await (await f.mf.getWorker('engine')).scheduled({ cron: '*/15 * * * *' });
  assert.equal(await get(modern.token), null);
  assert.equal(await proof(modern.token), null);
  for (const { rootId, token } of [old, replacement]) {
    assert.deepEqual(await proof(token), { cleanup: null });
    assert.equal((await json(post('status', { rootId, token, abandon: true }))).state, 'idle');
  }
  assert.equal(calls('create'), 0);
});

test('a legacy create arriving after replacement retains exact proof beyond the preview grace period', async () => {
  const first = await preview();
  const { token, rootId } = first;
  const recovery = { at: Date.now(), checks: JSON.parse((await get(token)).checks) };
  const second = await preview(draftWithRoot(rootId));
  const proof = token => f.db.prepare('SELECT cleanup FROM submission_not_created WHERE token=?').bind(token).first();
  assert.ok((await proof(token)).cleanup);
  await json(post('create', { ...first, rootId: randomUUID() }), 422);
  assert.ok((await proof(token)).cleanup);
  await json(post('create', first), 422);
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(second.token).run();
  const cron = await f.mf.getWorker('engine');
  await cron.scheduled({ cron: '*/15 * * * *' });
  await f.db.prepare('UPDATE submission_not_created SET cleanup=0 WHERE cleanup IS NOT NULL').run();
  await cron.scheduled({ cron: '*/15 * * * *' });
  assert.equal(await proof(second.token), null);
  const request = { rootId, token, abandon: true, recovery };
  assert.equal((await json(post('status', request))).state, 'idle');
  assert.equal(await get(token), null);
  assert.deepEqual(await proof(token), { cleanup: null });
  assert.equal(calls('create'), 0);
  const next = await preview(draftWithRoot(rootId));
  assert.equal((await json(post('create', next))).state, 'created');
  assert.equal(await proof(token), null);
  assert.equal((await json(post('status', request))).state, 'created');
  assert.equal(calls('create'), 1);
});

test('retired attempts prove non-creation only for the exact root and token, even after cleanup', async () => {
  const first = await preview();
  const { rootId, token } = first;
  const recovery = { at: Date.now(), checks: JSON.parse((await get(token)).checks) };
  const check = { rootId, token, abandon: true, recovery };
  const second = await preview(draftWithRoot(rootId));
  await json(post('create', first), 422);
  assert.equal((await json(post('status', check))).state, 'idle');
  assert.equal((await get(second.token)).phase, 'preview');
  const other = await preview();
  await json(post('status', { ...check, rootId: other.rootId }), 422);
  assert.equal((await get(other.token)).phase, 'preview');
  assert.equal(calls('create'), 0);

  f.provider.overrides.set('create', () => new Response(null, { status: 400 }));
  assert.equal((await json(post('create', second))).state, 'rejected');
  await f.db.prepare('UPDATE submissions SET cleanup=unixepoch()-1 WHERE token=?').bind(second.token).run();
  await preview();
  assert.equal(await get(second.token), null);
  const rejected = { ...check, token: second.token };
  for (let i = 0; i < 2; i++) {
    assert.equal((await json(post('status', rejected))).state, 'rejected');
    assert.equal((await json(post('status', check))).state, 'idle');
  }
  assert.equal(await get(second.token), null);
  const third = await preview(draftWithRoot(rootId));
  f.provider.overrides.set('create', () => new Response(null, { status: 503 }));
  assert.equal((await json(post('create', third))).state, 'pending');
  assert.equal((await json(post('status', rejected))).state, 'pending');
  assert.equal((await json(post('status', check))).state, 'pending');
  assert.equal(calls('create'), 2);
});

test('lost result survives a new login; verify author, search, read again and handle modified candidate', async () => {
  const ticket = await preview();
  const { rootId } = ticket;
  f.provider.overrides.set('create', () => new Response(null, { status: 503 }));
  assert.equal((await json(post('create', ticket))).state, 'pending');
  const renewed = { cookie: await f.login() };
  const reconcile = patch => post('reconcile', { rootId, token: ticket.token, ...patch }, renewed);
  const item = { id: 55, issueKey: 'A-55', summary: '【导出】测试标题', description: ticket.input.description, projectId: 101,
    attachments: [], created: new Date().toISOString(), updated: new Date().toISOString(),
    createdUser: { id: 1, name: '测试成员' }, privateInfo: 'omit-me' };
  f.provider.overrides.set('sources', () => Response.json(item));
  f.provider.overrides.set('search', url => {
    assert.equal(url.searchParams.get('projectId[]'), '101');
    assert.equal(url.searchParams.get('createdUserId[]'), '1');
    return Response.json([item]);
  });
  const list = await json(reconcile({ keyword: '导出' }));
  assert.equal(list.issues[0].url, backlog + '/view/A-55');
  assert.doesNotMatch(JSON.stringify(list), /omit-me|正文见说明/);
  await json(reconcile({ key: 'B-55' }), 422);
  const action = { key: item.issueKey, confirm: true };
  item.createdUser.id = 2;
  const foreign = await json(reconcile({ key: item.issueKey }));
  assert.equal(foreign.matches.creator, false);
  await json(reconcile({ ...action, proof: foreign.proof }), 422);
  item.createdUser.id = 1;
  const first = await json(reconcile({ key: item.issueKey }));
  assert.equal(first.state, 'candidate');
  assert.ok(Object.values(first.matches).every(Boolean));
  for (const token of [undefined, randomUUID()]) {
    await json(reconcile({ token, keyword: '导出' }), 422);
    await json(reconcile({ token, key: item.issueKey }), 422);
    await json(reconcile({ token, ...action, proof: first.proof }), 422);
  }
  assert.equal((await get(ticket.token)).phase, 'pending');
  item.updated = new Date(Date.now() + 3000).toISOString();
  item.summary = '稍后改过标题';
  const second = await json(reconcile({ ...action, proof: first.proof }));
  assert.equal(second.state, 'candidate');
  assert.equal(second.matches.summary, false);
  assert.notEqual(first.proof, second.proof);
  const result = await json(reconcile({ ...action, proof: second.proof }));
  assert.deepEqual(result, { state: 'created', key: 'A-55', url: backlog + '/view/A-55' });
  await json(reconcile({ token: randomUUID(), ...action, proof: second.proof }), 422);
  assert.deepEqual(await json(post('preview', draftWithRoot(rootId))), result);
  assert.equal(calls('create'), 1);
});

test('a full lost receipt can be compared beside a late unreserved preview after cleanup', async () => {
  const ticket = await preview();
  const { rootId, token } = ticket;
  const recovery = { at: Date.now(), checks: JSON.parse((await get(token)).checks) };
  const created = await json(post('create', ticket));
  assert.equal(created.state, 'created');
  await f.db.prepare('UPDATE submissions SET cleanup=0 WHERE token=?').bind(token).run();
  const late = await json(post('preview', { ...draftWithRoot(rootId), reserveBeforeCreate: true,
    input: { ...ticket.input, summary: '迟到的预览' } }));
  const { manual } = await json(post('status', { rootId, token, recovery, abandon: true, restore: true }));
  assert.ok(manual);
  assert.equal((await get(late.token)).confirmed, 0);
  const date = new Date().toISOString();
  f.provider.overrides.set('sources', () => Response.json({
    id: 77, issueKey: created.key, summary: '【导出】测试标题', description: ticket.input.description,
    projectId: 101, attachments: [], created: date, updated: date, createdUser: { id: 1, name: '测试成员' },
  }));
  const request = { rootId, token, manual, key: created.key };
  const { proof, matches } = await json(post('reconcile', request));
  assert.ok(Object.values(matches).every(Boolean));
  assert.equal((await get(late.token)).phase, 'preview');
  assert.equal((await json(post('reconcile', { ...request, proof, confirm: true }))).key, created.key);
  assert.equal(calls('create'), 1);
});
