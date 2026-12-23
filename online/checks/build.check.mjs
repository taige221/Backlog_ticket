import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emit } from '../build.mjs';
import { configs, configure } from '../config.mjs';

const stage = {
  environment: 'staging', project: 'ticket-staging', origin: 'https://ticket-staging.pages.dev',
  databaseId: '12345678-1234-1234-1234-123456789abc', backlogOrigin: 'https://example.backlog.com',
};
const prod = {
  ...stage, environment: 'production', project: 'ticket-production', origin: 'https://tickets.example.com',
  databaseId: 'abcdef12-1234-1234-1234-123456789abc',
};

test('deployments require a pinned Backlog space and isolated project, canonical origin and database', () => {
  for (const setting of [
    { project: stage.project }, { origin: stage.origin }, { databaseId: stage.databaseId }, { sessionKey: 'unsafe' },
    { backlogOrigin: '' }, { backlogOrigin: 'https://fake.backlog.com.attacker.test' },
    { backlogOrigin: 'https://foo@space.backlog.jp' }, { backlogOrigin: 'http://space.backlog.jp' },
    { backlogOrigin: 'https://space.backlog.com/other' }, { clientSecret: 'unsafe' },
    { origin: 'https://branch.ticket-production.pages.dev' }, { origin: 'http://unsafe.example.com' },
    { databaseId: 'bad' }, { origin: 'https://example.com/path' }, { environment: 'staging' },
  ]) assert.throws(() => configs('production', { ...prod, ...setting }, stage));
  assert.throws(() => configs('dev', stage));
  assert.doesNotThrow(() => configs('staging', { ...stage, backlogOrigin: 'https://test.backlog.jp' }));
  assert.doesNotThrow(() => configs('production', prod, stage));
});

test('private Worker is the only place with D1, precompiled UI and application bindings', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'ticket-build-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const dir = await emit(parent);
  const files = configs('staging', stage, prod);
  await configure(dir, files);
  const { worker, pages } = files;
  assert.equal(worker.workers_dev, false);
  assert.equal(worker.vars.BACKLOG_ORIGIN, stage.backlogOrigin);
  assert.deepEqual(Object.keys(worker.vars).sort(), ['BACKLOG_ORIGIN', 'PUBLIC_ORIGIN', 'TICKET_ENV']);
  assert.ok(!JSON.stringify(pages).includes(stage.backlogOrigin));
  assert.equal(worker.preview_urls, false);
  assert.deepEqual(pages.env.preview.services, []);
  assert.equal(pages.env.preview.vars.PUBLIC_ORIGIN, '');
  assert.equal(pages.env.production.services[0].service, worker.name);
  assert.equal(pages.env.production.vars.PUBLIC_ORIGIN, worker.vars.PUBLIC_ORIGIN);
  assert.equal(worker.d1_databases[0].database_id, stage.databaseId);
  assert.equal(JSON.stringify(pages).includes(stage.databaseId), false);
  const assets = join(dir, 'pages', 'public');
  assert.deepEqual((await readdir(assets)).sort(), ['404.html', '_worker.js']);
  assert.deepEqual(await readdir(join(dir, 'worker', 'bundle')), ['index.js']);
  const entry = await readFile(join(assets, '_worker.js'), 'utf8');
  const engine = await readFile(join(dir, 'worker', worker.main), 'utf8');
  assert.doesNotMatch(entry, /<!doctype|project-picker|backlog_user_id|localStorage/i);
  assert.match(engine, /project-picker/);
  for (const text of [entry, engine]) {
    assert.doesNotMatch(text, /node:fs|node:path|node:child_process|process\.env|credentials\.json|sourceMappingURL|\.local\.json|ticket-fixture|BEGIN PRIVATE KEY/);
    assert.ok(!text.includes(stage.backlogOrigin) && !text.includes(stage.databaseId));
  }
});
