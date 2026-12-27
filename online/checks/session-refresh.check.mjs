import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { sessionCookie, stateCookie } from '../http.js';
import { digest, open, seal, tokenType } from '../worker/cookies.js';
import { fixture, origin, setCookie } from './fixture.mjs';

let f;
before(async () => { f = await fixture(); });
afterEach(() => f.provider.overrides.clear());
after(async () => f?.mf.dispose());
const now = () => Math.floor(Date.now() / 1000);
const api = cookie => f.request('/api/session', cookie);
const summary = id => f.db.prepare('SELECT * FROM login_summary WHERE backlog_user_id=?').bind(id).first();
const logout = cookie => f.request('/auth/logout', cookie, {
  method: 'POST', headers: { Origin: origin, 'X-Ticket-Logout': '1' },
});
const renewed = (id = 1) => Response.json({
  token_type: 'Bearer', expires_in: 3600,
  access_token: 'fixture-access-' + id + '-new', refresh_token: 'rotated-' + id,
});

async function read(cookie) {
  const value = cookie.slice(sessionCookie.length + 1);
  const hash = await digest(value);
  const row = await f.db.prepare('SELECT * FROM oauth_sessions WHERE session_hash=?').bind(hash).first();
  return { value, hash, row, pair: await open(f.bindings, tokenType, row?.token_box, value) };
}

// Advance the upstream credential independently of the fixed browser and D1 expiry.
async function expire(cookie) {
  const { value, hash, row, pair } = await read(cookie);
  const box = await seal(f.bindings, tokenType, {
    ...pair, access: 'expired', expires: now() - 1, refreshAt: now() - 91,
  }, row.expires_at, value);
  await f.db.prepare('UPDATE oauth_sessions SET token_box=? WHERE session_hash=?').bind(box, hash).run();
}

test('fixed eight-hour session survives hourly rotation and parallel tabs refresh only once', async () => {
  const response = await f.finish(await f.start());
  const line = setCookie(response, sessionCookie);
  const ttl = Number(/Max-Age=(\d+)/.exec(line)[1]);
  assert.ok(ttl > 28770 && ttl <= 28800);
  const cookie = line.split(';')[0];
  const { value, hash, row, pair } = await read(cookie);
  const user = await open(f.bindings, sessionCookie, value);
  assert.equal(user.exp - user.iat, 28800);
  assert.equal(user.exp, row.expires_at);
  assert.ok(pair.expires < user.exp);
  assert.equal(user.access, undefined);
  assert.equal(user.refresh, undefined);
  assert.doesNotMatch(JSON.stringify(row), /fixture-access|fixture-refresh/);
  assert.equal(await open(f.bindings, tokenType, row.token_box, (await read(await f.login())).value), null);
  const beforeRotation = await summary(1);
  await expire(cookie);
  const seen = [];
  f.provider.overrides.set('refresh', async refresh => {
    seen.push(refresh);
    await new Promise(resolve => setTimeout(resolve, 80));
    return renewed();
  });
  assert.equal((await f.request('/style.css', cookie)).status, 200);
  assert.equal((await f.request('/api/projects/private', cookie)).status, 403);
  assert.deepEqual(seen, []);
  const responses = await Promise.all([api(cookie), api(cookie), api(cookie)]);
  for (const res of responses) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.has('Set-Cookie'), false);
    assert.doesNotMatch(await res.text(), /fixture-access|fixture-refresh|rotated-|token_box/);
  }
  assert.deepEqual(seen, ['fixture-refresh-1']);
  const next = await read(cookie);
  assert.equal(next.pair.access, 'fixture-access-1-new');
  assert.equal(next.row.session_hash, hash);
  assert.equal(next.row.expires_at, user.exp);
  await expire(cookie);
  assert.equal((await api(cookie)).status, 200);
  assert.deepEqual(seen, ['fixture-refresh-1', 'rotated-1']);
  assert.deepEqual(await summary(1), beforeRotation);
  await expire(cookie);
  await f.db.prepare('UPDATE oauth_sessions SET expires_at=unixepoch() WHERE session_hash=?').bind(hash).run();
  assert.equal((await api(cookie)).status, 401);
  assert.equal(seen.length, 2);
});

test('login summary counts only successful completions, keeps first login and separates accounts', async () => {
  await f.db.prepare('DELETE FROM login_summary').run();
  const pending = async () => setCookie(await f.exchangeCode(await f.start()), stateCookie).split(';')[0];
  await f.finish(await f.start(), 'fixture-code-3');
  await f.finish(await f.start(), 'invalid');
  const cancelled = await pending();
  await logout(cancelled);
  await f.complete(cancelled);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM login_summary').first('n'), 0);

  f.provider.overrides.set('myself', () => Response.json({
    id: 1, userId: 'member-one', name: '测试成员', mailAddress: 'private@example.test',
  }));
  const start = now();
  const credential = await pending();
  assert.equal(await summary(1), null);
  const attempts = await Promise.all([f.complete(credential), f.complete(credential)]);
  const success = attempts.filter(r => r.headers.get('location') === origin + '/');
  assert.equal(success.length, 1);
  const cookie = setCookie(success[0], sessionCookie).split(';')[0];
  const first = await summary(1);
  assert.ok(first.first_login_at >= start && first.first_login_at <= now());
  assert.deepEqual(first, {
    environment: f.bindings.TICKET_ENV, issuer: f.bindings.BACKLOG_ORIGIN, audience: origin,
    backlog_user_id: 1, account: 'member-one', display_name: '测试成员',
    first_login_at: first.first_login_at, last_login_at: first.first_login_at, login_count: 1,
  });
  assert.doesNotMatch(await (await api(cookie)).text(), /member-one|login_count|first_login_at/);
  await logout(cookie);
  await f.complete(credential);
  assert.deepEqual(await summary(1), first);

  // Age both timestamps to verify a repeat login without timing-sensitive sleeps.
  await f.db.prepare('UPDATE login_summary SET first_login_at=1, last_login_at=1').run();
  f.provider.overrides.set('myself', () => Response.json({
    id: 1, name: '新名字', userId: null, nulabAccount: { uniqueId: 'renamed' },
  }));
  await Promise.all([f.login(), f.login()]);
  const again = await summary(1);
  assert.equal(again.first_login_at, 1);
  assert.ok(again.last_login_at >= start);
  assert.equal(again.login_count, 3);
  assert.equal(again.display_name, '新名字');
  assert.equal(again.account, 'renamed');
  f.provider.overrides.delete('myself');
  await f.login(2);
  assert.equal((await summary(2)).login_count, 1);
  assert.equal((await summary(2)).account, null);
  assert.deepEqual(await summary(1), again);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM login_summary').first('n'), 2);
});

test('temporary outages permit retry, invalid grants and changed accounts revoke access', async () => {
  for (const reply of [() => renewed(2), () => Response.json({ error: 'invalid_grant' }, { status: 400 })]) {
    const cookie = await f.login();
    await expire(cookie);
    f.provider.overrides.set('refresh', () => new Response(null, { status: 503 }));
    assert.equal((await api(cookie)).status, 503);
    assert.equal((await read(cookie)).row.refresh_until, 0);
    f.provider.overrides.set('refresh', reply);
    assert.equal((await api(cookie)).status, 401);
    assert.equal((await read(cookie)).row, null);
    assert.equal((await api(cookie)).status, 401);
  }
});

test('a profile outage after rotation keeps the new pair untrusted until verified', async () => {
  const cookie = await f.login();
  await expire(cookie);
  f.provider.overrides.set('refresh', () => renewed());
  f.provider.overrides.set('myself', () => new Response(null, { status: 503 }));
  const before = f.provider.calls.length;
  assert.equal((await api(cookie)).status, 503);
  assert.deepEqual(f.provider.calls.slice(before), ['refresh', 'myself']);
  f.provider.overrides.delete('myself');
  assert.equal((await api(cookie)).status, 200);
  assert.deepEqual(f.provider.calls.slice(before), ['refresh', 'myself', 'myself', 'projects']);
  assert.equal((await read(cookie)).pair.refresh, 'rotated-1');
});

test('logout during a refresh removes credentials and cannot be undone by the late response', async () => {
  const cookie = await f.login();
  const { row } = await read(cookie);
  await expire(cookie);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.provider.overrides.set('refresh', async () => {
    started.resolve();
    await resume.promise;
    return renewed();
  });
  const pending = api(cookie);
  await Promise.race([started.promise, pending.then(() => assert.fail('missing refresh'))]);
  try { assert.equal((await logout(cookie)).status, 200); }
  finally { resume.resolve(); }
  assert.equal((await pending).status, 401);
  assert.equal((await api(cookie)).status, 401);
  const saved = await f.db.prepare('SELECT * FROM oauth_sessions WHERE challenge=?').bind(row.challenge).first();
  assert.equal(saved.session_hash, null);
  assert.equal(saved.token_box, null);
});

test('non-renewable logins and pre-upgrade sessions keep their shorter deadlines', async () => {
  f.provider.overrides.set('token', () => Response.json({
    access_token: 'fixture-access-1', expires_in: 600, token_type: 'Bearer',
  }));
  const response = await f.finish(await f.start());
  assert.match(setCookie(response, sessionCookie), /Max-Age=(600|5\d\d);/);
  const expires = now() + 3600;
  const value = await seal(f.bindings, sessionCookie, { id: 1, name: '测试成员', access: 'fixture-access-1' }, expires);
  await f.db.prepare('INSERT INTO oauth_sessions(challenge,session_hash,expires_at) VALUES(?,?,?)')
    .bind('legacy', await digest(value), expires).run();
  const legacy = sessionCookie + '=' + value;
  assert.equal((await api(legacy)).status, 200);
  assert.equal((await logout(legacy)).status, 200);
  assert.equal((await api(legacy)).status, 401);
});
