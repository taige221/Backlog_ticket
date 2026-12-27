import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import pages from '../pages.js';
import { session } from '../worker/oauth.js';
import { fixture, origin, backlog, callback, setCookie } from './fixture.mjs';

const stateName = '__Host-ticket-state', sessionName = '__Host-ticket-session';
const capabilities = { draft: true, source: false, create: false, ai: false, vision: false, models: [] };
const expected = [{ id: 'alpha', key: 'A', name: '票据管理' }, { id: 'beta', key: 'B', name: '报表与导出' }];
const privateData = /fixture-(?:secret|code|access|refresh)|private@example\.test|provider-detail|backlog_user_id/;
let f;
before(async () => { f = await fixture(); });
afterEach(() => f?.provider.overrides.clear());
after(async () => { await f?.mf.dispose(); });

async function rejected(status, ...args) {
  const res = await f.request(...args);
  assert.equal(res.status, status, args[0]);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await res.json(), { error: 'access_denied' });
  return res;
}

function checkCookie(response, name, clear = false) {
  const line = setCookie(response, name);
  assert.doesNotMatch(line, /;\s*Domain=/i);
  for (const attr of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Lax']) assert.ok(line.split(/;\s*/).includes(attr));
  const cookie = line.split(';')[0];
  if (clear) {
    assert.equal(cookie, name + '=');
    assert.match(line, /Max-Age=0(?:;|$)/);
  } else {
    assert.ok(cookie.length > name.length + 1);
    const ttl = Number(/Max-Age=(\d+)/.exec(line)?.[1]);
    assert.ok(ttl > 0 && ttl <= (name === stateName ? 600 : 8 * 3600));
  }
  return cookie;
}

async function checkCallback(res, path) {
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), origin + path);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.doesNotMatch(JSON.stringify([...res.headers]) + await res.text(), privateData);
  checkCookie(res, stateName, true);
  const active = res.headers.getSetCookie().filter(line => !line.includes('Max-Age=0'));
  assert.equal(active.length, path === '/' ? 1 : 0);
  if (path === '/') return checkCookie(res, sessionName);
}

test('unknown paths, methods, preview hosts, foreign origins and cross-site APIs stop at Pages', async () => {
  const before = f.provider.calls.length;
  for (const path of ['/api/config', '/api/close', '/api/files', '/api/runs', '/api/submissions/preview',
    '/api/session?project=alpha', '/api/projects/a%2Fb', '/index.html', '/.ticket/config.json', '/_worker.js',
    '/auth/backlog/start?redirect_uri=https://other.test']) await rejected(404, path);
  for (const method of ['POST', 'DELETE', 'OPTIONS']) await rejected(405, '/api/session', null, { method });
  for (const url of ['https://abc.ticket-staging.pages.dev/', 'https://ticket-staging.pages.dev.example.test/',
    'https://ticket-production.pages.dev/api/projects', 'http://ticket-staging.pages.dev/', origin + ':444/',
    'https://abc.ticket-staging.pages.dev/auth/backlog/callback?state=fake&code=abc']) {
    await rejected(403, url, null, { headers: { 'X-Forwarded-Host': new URL(origin).host } });
  }
  for (const headers of [{ Origin: 'https://wrong.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    await rejected(403, '/api/session', null, { headers });
    await rejected(403, '/auth/backlog/start', null, { headers });
  }
  assert.equal(f.provider.calls.length, before);
});

test('gateway forwards only the ticket cookies and never trusts identity headers', async () => {
  const req = new Request(origin + '/api/session', { headers: {
    Cookie: 'other=DROP; __Host-ticket-session=abc; __Host-ticket-state=xyz',
    Authorization: 'Bearer invalid', 'Cf-Access-Jwt-Assertion': 'fake',
    'X-Internal-User': 'two', 'Cf-Access-Authenticated-User-Email': 'fake@example.test',
  } });
  let sent;
  const ENGINE = { fetch(url, init) { sent = new Request(url, init); return new Response(); } };
  assert.equal((await pages.fetch(req, { ENGINE })).status, 403);
  assert.equal((await pages.fetch(req, { PUBLIC_ORIGIN: origin })).status, 503);
  assert.equal((await pages.fetch(req, { PUBLIC_ORIGIN: origin, ENGINE })).status, 200);
  assert.deepEqual([...sent.headers], [['cookie', '__Host-ticket-state=xyz; __Host-ticket-session=abc']]);
  assert.equal(sent.redirect, 'manual');
});

test('only the login shell and its stylesheet are public, even with spoofed credentials', async () => {
  const headers = { Authorization: 'Bearer fixture-access-1', 'X-Internal-User': '1', 'Cf-Access-Jwt-Assertion': 'fake' };
  for (const path of ['/', '/login/denied', '/login/error', '/login.css']) {
    const res = await f.request(path, null, { headers });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const text = await res.text();
    assert.doesNotMatch(text, /project-picker|\/app\.js|测试成员|HIDDEN|\{\{/);
    if (path !== '/login.css') assert.match(text, /href="\/auth\/backlog\/start"/);
  }
  for (const path of ['/app.js', '/style.css', '/reader/excel.js', '/reader/pdf.mjs', '/reader/cmaps/UniJIS-UCS2-H.bcmap', '/api/session', '/api/projects', '/api/projects/alpha']) {
    await rejected(401, path, 'CF_Authorization=other', { headers });
  }
});

test('Backlog login uses fixed endpoints, one-time browser state and no plaintext credentials in D1', async () => {
  const a = await f.start(), b = await f.start();
  assert.equal(a.redirect.origin + a.redirect.pathname, backlog + '/OAuth2AccessRequest.action');
  assert.ok(a.state.length >= 32);
  assert.notEqual(a.state, b.state);
  assert.deepEqual([...a.redirect.searchParams].sort(), [
    ['client_id', 'fixture-client'], ['redirect_uri', callback], ['response_type', 'code'], ['state', a.state],
  ]);
  checkCookie(a.response, stateName);
  const before = f.provider.calls.length;
  const responses = await Promise.all([f.finish(a), f.finish(a)]);
  const ok = responses.find(res => res.headers.get('location') === origin + '/');
  assert.ok(ok);
  const cookie = await checkCallback(ok, '/');
  await checkCallback(responses.find(res => res !== ok), '/login/error');
  await checkCallback(await f.finish(a, 'fixture-code-2'), '/login/error');
  assert.deepEqual(f.provider.calls.slice(before), ['token', 'myself', 'projects']);
  const rows = JSON.stringify((await f.db.prepare('SELECT * FROM oauth_sessions').all()).results);
  assert.doesNotMatch(rows, privateData);
  for (const value of [a.state, a.cookie.split('=')[1], cookie.split('=')[1], '测试成员']) assert.ok(!rows.includes(value));
});

test('the short-lived transition never grants access, completion is atomic and cannot revive a revoked login', async () => {
  const start = await f.start();
  const before = f.provider.calls.length;
  const first = await f.exchangeCode(start);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get('location'), origin + '/auth/backlog/complete');
  assert.deepEqual(f.provider.calls.slice(before), ['token', 'myself']);
  assert.doesNotMatch(JSON.stringify([...first.headers]), privateData);
  const pending = checkCookie(first, stateName);
  assert.match(setCookie(first, stateName), /Max-Age=([1-9]|[1-5]\d|60);/);
  assert.equal(first.headers.getSetCookie().length, 1);
  await rejected(401, '/api/session', pending);
  await rejected(401, '/api/session', pending.replace(stateName, sessionName));
  await rejected(404, '/auth/backlog/complete?code=wrong', pending);
  await checkCallback(await f.complete(start.cookie), '/login/error');
  await checkCallback(await f.complete(pending + 'x'), '/login/error');
  await checkCallback(await f.complete(pending + '; ' + pending), '/login/error');
  const results = await Promise.all([f.complete(pending), f.complete(pending)]);
  const ok = results.filter(r => r.headers.get('location') === origin + '/');
  assert.equal(ok.length, 1);
  const session = await checkCallback(ok[0], '/');
  const duplicate = results.find(r => r !== ok[0]);
  assert.ok(!duplicate.headers.getSetCookie().some(line => line.startsWith(sessionName + '=')));
  assert.equal((await f.request('/api/session', session)).status, 200);
  await f.request('/auth/logout', session, { method: 'POST', headers: { Origin: origin, 'X-Ticket-Logout': '1' } });
  const count = f.provider.calls.length;
  await checkCallback(await f.complete(pending), '/login/denied');
  assert.equal(f.provider.calls.length, count);
  await rejected(401, '/api/session', session);
});

test('logout cancels a login in transit whether the browser still holds state or already has the transition', async () => {
  for (const original of [true, false]) {
    const start = await f.start();
    const pending = checkCookie(await f.exchangeCode(start), stateName);
    const response = await f.request('/auth/logout', original ? start.cookie : pending, {
      method: 'POST', headers: { Origin: origin, 'X-Ticket-Logout': '1' },
    });
    assert.equal(response.status, 200);
    const count = f.provider.calls.length;
    await checkCallback(await f.complete(pending), '/login/denied');
    assert.equal(f.provider.calls.length, count);
  }
});

test('missing, mismatched, forged and duplicate state or code fail before token exchange', async () => {
  const a = await f.start(), b = await f.start();
  const before = f.provider.calls.length;
  for (const cookie of ['', b.cookie, a.cookie + 'x', a.cookie + '; ' + a.cookie]) {
    await checkCallback(await f.finish({ ...a, cookie }), '/login/error');
  }
  for (const suffix of ['&state=extra&code=valid', '&code=a&code=b', '', '&code=%20']) {
    const { state, cookie } = await f.start();
    await checkCallback(await f.request(callback + '?state=' + state + suffix, cookie), '/login/error');
  }
  const denied = await f.request(callback + '?state=' + b.state + '&error=access_denied&error_description=provider-detail', b.cookie);
  await checkCallback(denied, '/login/denied');
  assert.equal(f.provider.calls.length, before);
});

test('unmapped accounts, invalid grants and malformed provider responses cannot issue sessions', async () => {
  await checkCallback(await f.finish(await f.start(), 'fixture-code-3'), '/login/denied');
  await checkCallback(await f.finish(await f.start(), 'fixture-code-invalid'), '/login/error');
  for (const [endpoint, payload] of [
    ['token', { access_token: 'fixture-access-1', expires_in: 0, token_type: 'Bearer' }],
    ['token', { access_token: 'fixture-access-1', expires_in: 600, token_type: 'Basic' }],
    ['myself', { id: '1', name: '测试成员' }], ['myself', { id: 1, name: '' }], ['projects', { error: 'provider-detail' }],
  ]) {
    f.provider.overrides.set(endpoint, () => Response.json(payload));
    await checkCallback(await f.finish(await f.start()), '/login/error');
    f.provider.overrides.clear();
  }
});

test('OAuth and project requests never follow provider redirects or expose upstream failures', async () => {
  const cookie = await f.login();
  for (const path of ['token', 'myself', 'projects']) {
    f.provider.overrides.set(path, () => Response.redirect('https://other.test/provider-detail', 307));
    await checkCallback(await f.finish(await f.start()), '/login/error');
    if (path === 'projects') await rejected(503, '/api/projects', cookie);
    f.provider.overrides.clear();
  }
  for (const [status, expectedStatus] of [[500, 503], [403, 403], [401, 401]]) {
    f.provider.overrides.set('projects', () => new Response('provider-detail', { status }));
    const res = await rejected(expectedStatus, '/api/session', cookie);
    if (status === 401) checkCookie(res, sessionName, true);
  }
  f.provider.overrides.clear();
  await rejected(401, '/api/session', cookie);
});

test('members only see the intersection of their own Backlog and environment grants', async () => {
  const cookie = await f.login();
  for (const path of ['/', '/app.js', '/style.css']) {
    const res = await f.request(path, cookie);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(res.headers.get('cache-control'), /no-store/);
    const body = await res.text();
    assert.ok(body.length > 100);
    assert.doesNotMatch(body, /HIDDEN|X-Internal-User|backlog_user_id|node:fs|\.ticket\/|api\/config/);
  }
  const res = await f.request('/api/session', cookie, { headers: { 'X-Internal-User': '2' } });
  assert.equal(res.status, 200);
  const { partition, ...details } = await res.json();
  assert.match(partition, /^[\w-]{43}$/);
  assert.deepEqual(details, { name: '测试成员', environment: 'staging', projects: expected, capabilities });
  assert.deepEqual(await (await f.request('/api/projects', cookie)).json(), { projects: expected });
  assert.deepEqual(await (await f.request('/api/projects/alpha', cookie)).json(), { project: expected[0], capabilities });
  for (const id of ['off', 'private', 'missing', 'constructor']) await rejected(403, '/api/projects/' + id, cookie);
  const second = await f.login(2);
  await rejected(403, '/api/projects/alpha', second);
  assert.equal((await f.request('/api/projects/private', second)).status, 200);
});

test('old sessions cannot retain a renamed, replaced, archived or revoked Backlog project', async t => {
  const cookie = await f.login();
  const user = f.provider.users.get(1);
  const original = user.projects;
  t.after(() => { user.projects = original; });
  for (const change of [{ id: 999 }, { projectKey: 'OTHER' }, { archived: true }]) {
    user.projects = [{ ...original[0], ...change }, ...original.slice(1)];
    await rejected(403, '/api/projects/alpha', cookie);
    assert.deepEqual(await (await f.request('/api/projects', cookie)).json(), { projects: [expected[1]] });
  }
  user.projects = [];
  await rejected(403, '/api/session', cookie);
  await checkCallback(await f.finish(await f.start()), '/login/denied');
});

test('project identity is immutable while granted and all grant fields remain authoritative', async () => {
  const cookie = await f.login();
  for (const change of ["site='https://other.test'", "project_key='OTHER'", "id='reused'", 'backlog_project_id=999']) {
    await assert.rejects(f.db.prepare("UPDATE projects SET " + change + " WHERE id='alpha'").run(), /Remove project grants/);
  }
  for (const [column, value, restore] of [
    ['backlog_user_id', 2, 1], ['backlog_user_id', 1.5, 1], ['backlog_user_id', 2 ** 53, 1],
    ['backlog_user_id', 'missing', 1], ['subject', 'other', '1'], ['audience', 'old', origin],
    ['issuer', 'wrong', backlog], ['enabled', 0, 1],
  ]) {
    const update = f.db.prepare("UPDATE grants SET " + column + "=? WHERE project_id='alpha'");
    await update.bind(value).run();
    try { await rejected(403, '/api/projects/alpha', cookie); }
    finally { await update.bind(restore).run(); }
  }
  assert.equal((await f.request('/api/projects/alpha', cookie)).status, 200);
});

test('forged, duplicated, expired and replayed cookies fail, logout requires a same-origin POST', async () => {
  const cookie = await f.login();
  const state = await f.start();
  for (const forged of [sessionName + '=fake', cookie + 'x', cookie + '; ' + cookie, state.cookie.replace(stateName, sessionName)]) {
    await rejected(401, '/api/session', forged);
  }
  await rejected(405, '/auth/logout', cookie);
  for (const headers of [{ Origin: origin }, { 'X-Ticket-Logout': '1' }, { Origin: 'https://other.test', 'X-Ticket-Logout': '1' }]) {
    await rejected(403, '/auth/logout', cookie, { method: 'POST', headers });
  }
  assert.equal((await f.request('/api/session', cookie)).status, 200);
  const res = await f.request('/auth/logout', cookie, { method: 'POST', headers: { Origin: origin, 'X-Ticket-Logout': '1' } });
  assert.equal(res.status, 200);
  checkCookie(res, sessionName, true);
  checkCookie(res, stateName, true);
  await rejected(401, '/api/session', cookie);
  const expiring = await f.login();
  await f.db.prepare('UPDATE oauth_sessions SET expires_at=0').run();
  await rejected(401, '/api/session', expiring);
});

test('switching users revokes the previous session even when the new account is denied', async () => {
  for (const [id, path] of [[2, '/'], [3, '/login/denied']]) {
    const old = await f.login();
    const start = await f.start();
    const exchange = await f.exchangeCode({ ...start, cookie: start.cookie + '; ' + old }, 'fixture-code-' + id);
    checkCookie(exchange, sessionName, true);
    const res = await f.complete(checkCookie(exchange, stateName));
    const next = await checkCallback(res, path);
    await rejected(401, '/api/session', old);
    if (next) assert.equal((await (await f.request('/api/session', next)).json()).name, '第二成员');
    else assert.ok(!res.headers.getSetCookie().some(line => line.startsWith(sessionName + '=')));
  }
});

test('an encrypted session cannot cross a key rotation, client, site, origin or environment change', async () => {
  const req = new Request(origin + '/api/session', { headers: { cookie: await f.login() } });
  const env = { ...f.bindings, DB: f.db };
  assert.equal((await session(req, env)).user.id, 1);
  for (const change of [
    { SESSION_KEY: '32'.repeat(32) }, { BACKLOG_CLIENT_ID: 'another-client' },
    { PUBLIC_ORIGIN: 'https://other.pages.dev' }, { BACKLOG_ORIGIN: 'https://other.backlog.jp' },
    { TICKET_ENV: 'production' },
  ]) assert.equal(await session(req, { ...env, ...change }), null);
});

test('an unconfigured deployment exposes only an inactive sign-in page', async t => {
  const locked = await fixture({ configured: false });
  t.after(() => locked.mf.dispose());
  const response = await locked.request('/');
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /disabled>等待管理员配置/);
  assert.doesNotMatch(page, /href=\"\/auth\/backlog\/start\"|project-picker/);
  assert.equal((await locked.request('/auth/backlog/start')).status, 503);
  assert.equal((await locked.request('/api/session', await f.login())).status, 401);
  await checkCallback(await locked.finish(await f.start()), '/login/error');
  assert.deepEqual(locked.provider.calls, []);
});

test('login bounds expired-state cleanup without granting expired sessions or consuming active ones', async () => {
  const active = await f.login();
  for (let batch = 0; batch < 2; batch++) {
    await f.db.batch(Array.from({ length: 40 }, (_, i) => f.db.prepare(
      'INSERT INTO oauth_sessions (challenge, expires_at) VALUES (?, 0)'
    ).bind('expired-' + batch + '-' + i)));
  }
  await f.login();
  const expired = () => f.db.prepare('SELECT count(*) AS n FROM oauth_sessions WHERE expires_at=0').first('n');
  assert.equal(await expired(), 16);
  await f.login();
  assert.equal(await expired(), 0);
  assert.equal((await f.request('/api/session', active)).status, 200);
});

test('D1 unavailable fails closed with a generic error for existing members and new logins', async () => {
  const cookie = await f.login();
  await f.db.prepare('DROP TABLE grants').run();
  await rejected(503, '/api/session', cookie);
  await checkCallback(await f.finish(await f.start()), '/login/error');
});
