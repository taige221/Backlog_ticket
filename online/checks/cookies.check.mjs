import assert from 'node:assert/strict';
import { test } from 'node:test';
import { open, pendingType, receiptLifetime, receiptType, seal, sessionLifetime, stateLifetime } from '../worker/cookies.js';
import { exchange } from '../worker/access.js';
import { stateCookie, sessionCookie } from '../http.js';

const env = {
  SESSION_KEY: 'be'.repeat(32), TICKET_ENV: 'staging', PUBLIC_ORIGIN: 'https://ticket-staging.pages.dev',
  BACKLOG_ORIGIN: 'https://fixture.backlog.com', BACKLOG_CLIENT_ID: 'fixture',
};
const now = () => Math.floor(Date.now() / 1000);

test('cookie contexts and keys are isolated, including after key rotation within a worker', async () => {
  const member = { name: '测试メンバー', id: 1, access: 'fixture-access' };
  const value = await seal(env, sessionCookie, member, now() + sessionLifetime);
  const state = await seal(env, stateCookie, { state: 'fixture-state' }, now() + stateLifetime);
  assert.equal((await open(env, sessionCookie, value)).name, member.name);
  assert.equal((await open(env, stateCookie, state)).state, 'fixture-state');
  const pending = await seal(env, pendingType, { user: member }, now() + 60);
  assert.equal(await open(env, stateCookie, pending), null);
  assert.equal(await open(env, sessionCookie, pending), null);
  assert.equal(await open(env, pendingType, value), null);
  assert.equal(await open(env, pendingType, state), null);
  assert.notEqual(await seal(env, sessionCookie, member, now() + sessionLifetime), value);
  assert.equal(await open(env, stateCookie, value), null);
  assert.equal(await open(env, sessionCookie, state), null);
  for (const change of [{ SESSION_KEY: 'af'.repeat(32) }, { BACKLOG_CLIENT_ID: 'another' },
    { PUBLIC_ORIGIN: 'https://other.example' }, { TICKET_ENV: 'production' },
    { BACKLOG_ORIGIN: 'https://other.backlog.jp' }]) {
    assert.equal(await open({ ...env, ...change }, stateCookie, state), null);
    assert.equal(await open({ ...env, ...change }, sessionCookie, value), null);
  }
  assert.equal((await open(env, sessionCookie, value)).id, member.id);
  for (const invalid of ['v2.', 'v2.invalid', 'old.jwe.token.value.here', value.slice(0, -4),
    value.replace('v2.', 'v3.'), value + '=', 'v2.' + 'A'.repeat(3960)]) {
    assert.equal(await open(env, sessionCookie, invalid), null);
  }
});

test('cookies enforce the state, provider and session lifetimes on the server', async t => {
  const start = 1_800_000_000;
  let seconds = start;
  t.mock.method(Date, 'now', () => seconds * 1000);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'fixture-token', expires_in: 2, token_type: 'Bearer' }));
  const { access, expires } = await exchange(env, 'example', env.PUBLIC_ORIGIN + '/auth/backlog/callback');
  assert.equal(expires, start + 2);
  const token = await seal(env, sessionCookie, { access }, expires);
  const state = await seal(env, stateCookie, { state: 'test' }, start + 600);
  const pending = await seal(env, pendingType, {}, start + 60);
  const receipt = await seal(env, receiptType, { purpose: 'restore' }, start + receiptLifetime);
  assert.equal((await open(env, receiptType, receipt)).purpose, 'restore');
  assert.equal(await open(env, sessionCookie, receipt), null);
  assert.equal(await open(env, receiptType, pending), null);
  await assert.rejects(seal(env, receiptType, {}, start + receiptLifetime + 1));
  await assert.rejects(seal(env, pendingType, {}, start + 61));
  const full = await seal(env, sessionCookie, { access }, start + 28800);
  await assert.rejects(seal(env, stateCookie, {}, start + 601));
  await assert.rejects(seal(env, sessionCookie, {}, start + 28801));
  await assert.rejects(seal(env, sessionCookie, {}, start));
  seconds = start - 1;
  assert.equal(await open(env, sessionCookie, token), null);
  seconds = start + 1;
  assert.equal((await open(env, sessionCookie, token)).access, access);
  seconds++;
  assert.equal(await open(env, sessionCookie, token), null);
  seconds = start + 60;
  assert.equal(await open(env, pendingType, pending), null);
  seconds = start + 600;
  assert.equal(await open(env, receiptType, receipt), null);
  assert.equal(await open(env, stateCookie, state), null);
  assert.equal((await open(env, sessionCookie, full)).access, access);
  seconds = start + 3600;
  assert.ok(await open(env, sessionCookie, full));
  seconds = start + 28799;
  assert.ok(await open(env, sessionCookie, full));
  seconds++;
  assert.equal(await open(env, sessionCookie, full), null);
});
