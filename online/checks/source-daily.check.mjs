import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attempt, shouldRun, dueWindow, summarizeRun, fingerprint } from '../../scripts/source-sync/daily.mjs';

const ids = ['web', 'service'];
const privateValue = 'PRIVATE_FIXTURE_DO_NOT_LOG';
const usage = { requests: 12, statements: 32, rowsRead: 70, rowsWritten: 14, incomplete: false };
const counts = { id: 'web', changed: true, added: 1, modified: 2, deleted: 1, renamed: 0, batches: 1 };
const success = { id: 'web', result: [counts] };
const failure = { id: 'service', error: { code: 'D1_UNCERTAIN', message: privateValue } };
const report = { project: 'demo', action: 'sync', remote: true, results: [success], d1: usage };
const processResult = (body, status = 0) => ({ status, signal: null, stdout: JSON.stringify(body) + '\n', stderr: '' });

function summarize(proc, expectedOK) {
  const summary = summarizeRun(proc, ids);
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(privateValue));
  assert.equal(summary.ok, expectedOK);
  assert.ok(Array.isArray(summary.errors));
  assert.equal(summary.errors.length === 0, expectedOK);
  for (const { id, code } of summary.errors) {
    assert.ok(id === null || ids.includes(id));
    assert.ok(typeof code === 'string' && code.length > 0);
  }
  return summary;
}

test('daily windows change at 09:00 Beijing even across the year boundary', () => {
  const cutoff = Date.parse('2027-01-01T09:00:00+08:00');
  assert.equal(dueWindow(cutoff - 1), Date.parse('2026-12-31T01:00:00Z'));
  assert.equal(dueWindow(cutoff), cutoff);
  assert.equal(dueWindow(cutoff + 1), cutoff);
  assert.equal(dueWindow(Date.parse('2027-01-02T08:59:59+08:00')), cutoff);
  assert.equal(dueWindow(Date.parse('2027-01-02T09:00:00+08:00')), cutoff + 86400000);
});

test('each successful window skips repeated ticks, and failed attempts alert once per problem', () => {
  const now = Date.parse('2026-12-25T01:00:00Z');
  const alerts = [];
  const send = text => { alerts.push(text); return true; };
  const partial = () => summarizeRun(processResult({ ...report, results: [success, failure] }, 1), ids);
  const first = attempt(null, 'pin', partial, send, now);
  assert.equal(shouldRun(first, now + 1000, 'pin'), false);
  assert.equal(shouldRun(first, now + 1800000, 'pin'), true);
  const retry = attempt(first, 'pin', partial, send, now + 1800000);
  assert.deepEqual(alerts, ['同步失败，请检查本机记录。service D1_UNCERTAIN']);
  const hard = () => ({ ok: false, errors: [{ id: 'web', code: 'SUSPICIOUS' }] });
  const blocked = attempt(retry, 'pin', hard, send, now + 3600000);
  assert.equal(alerts.length, 2);
  assert.equal(shouldRun(blocked, now + 5400000, 'pin'), false);
  assert.equal(shouldRun({ ...blocked, errors: [...blocked.errors, ...first.errors] }, now + 5400000, 'pin'), true);
  const ok = attempt(retry, 'pin', () => summarizeRun(processResult(report), ids), send, now + 5400000);
  assert.equal(alerts.length, 2);
  assert.equal(shouldRun(ok, now + 7200000, 'pin'), false);
  assert.equal(shouldRun(ok, now + 7200000, 'new pin'), true);
  assert.equal(shouldRun(ok, now + 86400000, 'pin'), true);
});

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a config change before CLI startup fails closed before opening Git or D1', t => {
  const file = join(scratch(t), 'config.json');
  const content = JSON.stringify({ project: 'demo', repositories: [] });
  const cli = fileURLToPath(new URL('../../scripts/source-sync/cli.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, 'sync', '--config', file, '--due', '--fetch'], {
    encoding: 'utf8', env: { TICKET_SOURCE_CONFIG_SHA256: fingerprint(content) },
  });
  writeFileSync(file, content);
  assert.equal(run().status, 0);
  writeFileSync(file, content + '\n');
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stderr).code, 'CONFIG');
});

test('isolated runner disables credential logs, drops inherited keys and never puts tokens in argv or reports',
  { skip: process.platform === 'win32' }, t => {
  const root = scratch(t);
  const cli = join(root, 'scripts/source-sync');
  const auth = join(root, 'online/node_modules/wrangler/bin');
  const data = join(root, '.local/share/Backlog_ticket/staging-sync');
  for (const path of [cli, auth, join(data, 'auth'), join(root, '.ticket')]) mkdirSync(path, { recursive: true });
  copyFileSync(new URL('../../scripts/source-sync/daily.mjs', import.meta.url), join(cli, 'daily.mjs'));
  const input = JSON.stringify({ repositories: [{ id: 'web', daily: true, origin: 'fixture', ref: 'refs/remotes/origin/dev' }] });
  writeFileSync(join(root, '.ticket/source.staging.local.json'), input);
  writeFileSync(join(auth, 'wrangler.js'), `
    const env = process.env;
    if (env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_API_KEY || env.WRANGLER_WRITE_LOGS !== 'false' ||
        env.HOME !== env.XDG_CONFIG_HOME || env.HOME !== ${JSON.stringify(join(data, 'auth'))} ||
        process.argv.slice(2).join(' ') !== 'auth token --profile default --json') process.exit(2);
    console.log(JSON.stringify({type:'oauth',token:'${privateValue}'}));
  `);
  writeFileSync(join(cli, 'cli.mjs'), `
    export const dueWindow = () => 0, errorOf = () => ({ code: 'STORE' });
    const args = process.argv.slice(2);
    if (args[0] === 'sync') {
      if (args.slice(-3).join(' ') !== '--due --fetch --remote' || args.join(' ').includes('${privateValue}') ||
          process.env.HOME !== ${JSON.stringify(root)} || process.env.CLOUDFLARE_API_TOKEN !== '${privateValue}' ||
          process.env.TICKET_SOURCE_CONFIG_SHA256 !== '${fingerprint(input)}') process.exit(2);
      console.log(JSON.stringify(${JSON.stringify(report)}));
    }
  `);
  const module = pathToFileURL(join(cli, 'daily.mjs')).href;
  const script = `import {checkOrRun} from ${JSON.stringify(module)};
    console.log(JSON.stringify(checkOrRun('${fingerprint(input)}','isolated')));`;
  const p = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8',
    env: { HOME: root, CLOUDFLARE_API_KEY: 'inherited', CLOUDFLARE_API_TOKEN: 'inherited' } });
  assert.equal(p.status, 0);
  assert.doesNotMatch(p.stdout + p.stderr, new RegExp(privateValue));
  assert.equal(JSON.parse(p.stdout).ok, true);
});

test('daily sync accepts both a successful subset and an already up-to-date remote check', () => {
  summarize(processResult(report), true);
  summarize(processResult({ ...report, results: [] }), true);
});

test('daily errors keep the failed repository and known CLI code but discard free text', () => {
  const partial = { ...report, results: [success, failure], d1: { ...usage, incomplete: true } };
  const run = summarize(processResult(partial, 1), false);
  assert.deepEqual(run.errors, [{ id: 'service', code: 'D1_UNCERTAIN' }]);
  const global = summarize({ status: 1, signal: null, stdout: '',
    stderr: JSON.stringify({ code: 'D1_AUTH', message: privateValue }) }, false);
  assert.deepEqual(global.errors, [{ id: null, code: 'D1_AUTH' }]);
});

test('timeouts, process errors, bad JSON and nonzero exits cannot report successful sync', () => {
  const timeout = Object.assign(new Error(privateValue), { code: 'ETIMEDOUT' });
  for (const change of [
    { status: null, signal: 'SIGTERM' }, { status: null, error: timeout },
    { status: 1 }, { stdout: '' }, { stdout: privateValue }, { stdout: 'null' },
    { status: 1, stdout: '', stderr: JSON.stringify({ code: privateValue, message: privateValue }) },
  ]) summarize({ ...processResult(report), stderr: privateValue, ...change }, false);
});

test('a local, unrelated, malformed or unknown-repository report never counts as a remote daily run', () => {
  for (const change of [
    { action: 'status' }, { remote: false }, { remote: undefined }, { d1: undefined }, { results: null },
    { results: [null] }, { results: [success, success] }, { results: [failure] },
    { results: [{ id: 'web', result: [] }] }, { results: [{ id: 'web', result: [{ ...counts, id: 'service' }] }] },
    { results: [{ id: 'web', result: [{ ...counts, added: privateValue }] }] },
    { results: [{ id: privateValue, result: [{ ...counts, id: privateValue }] }] },
  ]) summarize(processResult({ ...report, ...change }), false);
  for (const id of ['service', privateValue]) {
    const entry = { id, error: { code: privateValue, message: privateValue } };
    summarize(processResult({ ...report, results: [entry] }, 1), false);
  }
});
