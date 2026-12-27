import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dueRepositories } from '../../scripts/source-sync/cli.mjs';

const cli = fileURLToPath(new URL('../../scripts/source-sync/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ticket-source-cli-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, 'private-store');
  const config = join(dir, 'config.json');
  const repository = id => ({
    id, directory: join(dir, id), ref: 'refs/heads/dev', directories: ['src'], extensions: ['.js'], excludeTests: true,
  });
  const git = async (repo, ...args) => (await exec('git', ['-c', 'user.name=Preview', '-c', 'user.email=preview@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], { env, cwd: repo.directory })).stdout.trim();
  async function commit(repo, content, name = 'private-file.js') {
    if (!existsSync(repo.directory)) {
      await mkdir(join(repo.directory, 'src'), { recursive: true });
      await git(repo, 'init', '-q', '-b', 'dev');
    }
    await writeFile(join(repo.directory, 'src', name), content);
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-qm', 'test');
    return git(repo, 'rev-parse', 'HEAD');
  }
  const save = (...repositories) => writeFile(config, JSON.stringify({ project: 'demo', stateDir, repositories }));
  async function run(action, ...flags) {
    const response = await exec(process.execPath, [cli, action, '--config', config, ...flags],
      { cwd: dir, env, timeout: 45000 }).catch(error => error);
    const { stdout, stderr, code = 0 } = response;
    assert.ok([0, 1].includes(code) && !response.killed, 'unexpected exit');
    assert.ok(!(stdout + stderr).includes(dir), 'absolute path disclosed');
    assert.doesNotMatch(stdout + stderr, /private-file|private-body|sensitive-key|fatal:|Error:|at file:/);
    const data = JSON.parse(stdout || stderr);
    if (code === 1 && !data.results) assert.ok(data.code && data.message);
    if (code === 0) assert.equal(stderr, '');
    return { ...data, exit: code };
  }
  return { dir, stateDir, repository, commit, save, run };
}

test('source CLI only considers daily repositories after their most recent 09:00 Beijing cutoff', () => {
  const repos = [{ id: 'today', daily: true }, { id: 'old', daily: true }, { id: 'new', daily: true }, { id: 'manual' }];
  const at = Date.parse('2026-01-01T09:00:00+08:00') / 1000;
  const statuses = [{ id: 'today', checkedAt: at }, { id: 'old', checkedAt: at - 86400 }];
  const due = now => dueRepositories(repos, statuses, now).map(repo => repo.id);
  assert.deepEqual(due(at - 1), ['new']);
  assert.deepEqual(due(at), ['old', 'new']);
  assert.deepEqual(dueRepositories(repos, statuses, at, true).map(repo => repo.id), ['today', 'old', 'new']);
  assert.deepEqual(dueRepositories(repos, [{id:'new',fetchedAt:at}], at, true).map(repo => repo.id), ['today', 'old']);
  assert.deepEqual(due(at + 86400 * 5), ['today', 'old', 'new']);
});

test('source CLI rejects implicit scans, mixed selectors and invalid configuration before opening storage', async t => {
  const { stateDir, repository, save, run } = await fixture(t);
  const web = repository('web');
  await save(web);
  for (const args of [
    ['sync'], ['scan', '--repo', 'web', '--fetch'], ['rollback', '--due'], ['status', '--all'],
    ['sync', '--repo', 'web', '--due'], ['sync', '--repo', 'web', '--repo', 'web'],
  ]) assert.equal((await run(...args)).code, 'USAGE');
  assert.equal((await run('sync', '--repo', 'web', '--repo', 'unregistered')).code, 'UNKNOWN_REPO');
  for (const invalid of [
    [web, web], [{ ...web, daily: 'false' }], [{ ...web, maxAgeHours: 0 }],
    [{ ...web, ref: 'refs/remotes/origin/dev', origin: 'https://sensitive-key@example.invalid/project' }],
    [{ ...web, extra: true }],
  ]) {
    await save(...invalid);
    assert.equal((await run('sync', '--repo', 'web')).code, 'CONFIG');
  }
  await save();
  assert.deepEqual((await run('sync', '--due')).results, []);
  assert.equal(existsSync(stateDir), false);
});

test('source CLI inventory is offline, selected only, and summarizes secrets without outputting them', async t => {
  const { stateDir, repository, save, run, commit } = await fixture(t);
  const repo = repository('web');
  await save(repo, repository('broken'));
  const text = 'private-body 申請';
  await commit(repo, text);
  await commit(repo, 'test', 'file.test.js');
  const sha = await commit(repo, 'const password = "sensitive-key-long"', 'credentials-in-source.js');
  const scan = await run('scan', '--repo', 'web');
  assert.equal(scan.exit, 0);
  assert.deepEqual(scan.repositories, [{
    id: 'web', sha, files: 1, bytes: Buffer.byteLength(text), excluded: { test: 1, suspicious: 1 }, publishable: false,
  }]);
  assert.equal((await run('scan', '--repo', 'broken')).code, 'SCAN');
  assert.equal(existsSync(stateDir), false);
  assert.equal((await run('sync', '--repo', 'web')).code, 'SUSPICIOUS');
  const review = join(stateDir, 'review.json');
  assert.equal((await run('scan', '--repo', 'web', '--review', review)).exit, 0);
  assert.deepEqual(JSON.parse(await readFile(review, 'utf8')), [{id:'web',sha,path:'src/credentials-in-source.js'}]);
  assert.equal((await run('scan', '--repo', 'web', '--review', review)).code, 'REVIEW');
  await save({ ...repo, excludePaths: ['src/credentials-in-source.js'] });
  const narrowed = await run('scan', '--repo', 'web');
  assert.equal(narrowed.repositories[0].publishable, true);
  assert.equal(narrowed.repositories[0].excluded.excluded_path, 1);
  await save({ ...repo, directories: ['empty'] });
  assert.equal((await run('sync', '--repo', 'web')).code, 'EMPTY');
  assert.deepEqual((await run('status', '--repo', 'web')).repositories, []);
});

test('source CLI pins supplemental blobs, reports sanitized failures and keeps the last published snapshot', async t => {
  const { repository, save, run, commit } = await fixture(t);
  const repo = repository('service');
  const name = 'main/resources/definition/document/document_ORDER.json';
  const text = '{"value":"private-body"}\n';
  const entry = { path: 'src/' + name, sha256: createHash('sha256').update(text).digest('hex') };
  const command = action => run(action, '--repo', repo.id);
  await commit(repo, 'private-body');
  await save({ ...repo, supplementalFiles: [entry] });
  const missing = await command('scan');
  assert.equal(missing.code, 'SUPPLEMENT_UNAVAILABLE');
  assert.match(missing.message, /缺失/);
  await mkdir(join(repo.directory, 'src/main/resources/definition/document'), { recursive: true });
  const published = await commit(repo, text, name);
  const inventory = await command('scan');
  assert.equal(inventory.repositories[0].files, 2);
  assert.equal(inventory.repositories[0].publishable, true);
  assert.equal((await command('sync')).exit, 0);
  await commit(repo, text + '\n', name);
  const changed = await command('sync');
  assert.equal(changed.code, 'SUPPLEMENT_CHANGED');
  assert.match(changed.message, /摘要/);
  assert.doesNotMatch(JSON.stringify([missing, changed]), /document_ORDER|[a-f0-9]{64}/);
  const { repositories } = await command('status');
  assert.equal(repositories[0].sha, published);
  assert.equal(repositories[0].files, 2);
});

test('source CLI mirror setup requires --fetch, checks origin and persists a rollback across processes', async t => {
  const { dir, stateDir, repository, commit, save, run } = await fixture(t);
  const upstream = repository('upstream');
  const first = await commit(upstream, 'private-body 1');
  const mirror = { ...repository('web'), ref: 'refs/remotes/origin/dev', origin: upstream.directory,
    label: 'private-body', purpose: dir };
  await save(mirror, repository('broken'));
  assert.equal((await run('sync', '--repo', 'web')).code, 'MIRROR');
  assert.equal(existsSync(mirror.directory), false);
  assert.equal((await run('sync', '--repo', 'web', '--fetch')).exit, 0);
  assert.equal(existsSync(join(mirror.directory, 'src')), false);
  const current = async () => (await run('status', '--repo', 'web')).repositories[0].sha;
  assert.equal(await current(), first);
  const second = await commit(upstream, 'private-body 2');
  assert.equal((await run('sync', '--repo', 'web')).exit, 0);
  assert.equal(await current(), first);
  assert.equal((await run('sync', '--repo', 'web', '--fetch')).exit, 0);
  assert.equal(await current(), second);
  const manifests = join(stateDir, 'manifests');
  const versions = [];
  for (const name of await readdir(manifests)) {
    const path = join(manifests, name);
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = await readFile(path, 'utf8');
    assert.doesNotMatch(text, /private-body/);
    versions.push(JSON.parse(text).sha);
  }
  assert.deepEqual(versions.sort(), [first, second].sort());
  assert.equal((await run('rollback', '--repo', 'web')).exit, 0);
  assert.equal(await current(), first);
  await save({ ...mirror, origin: join(dir, 'different') });
  assert.equal((await run('sync', '--repo', 'web', '--fetch')).code, 'MIRROR');
  assert.equal(await current(), first);
  assert.equal(await readFile(join(upstream.directory, 'src/private-file.js'), 'utf8'), 'private-body 2');
});

test('source CLI publishes manual groups together and processes due repositories independently', async t => {
  const { repository, save, run, commit } = await fixture(t);
  const good = { ...repository('web'), daily: true };
  const bad = { ...repository('broken'), daily: true };
  const manual = repository('manual');
  const first = await commit(good, 'private-body');
  await save(bad, good, manual);
  assert.equal((await run('sync', '--repo', good.id, '--repo', bad.id)).code, 'SCAN');
  assert.deepEqual((await run('status', '--repo', good.id)).repositories, []);
  const sync = await run('sync', '--due');
  assert.equal(sync.exit, 1);
  assert.deepEqual(sync.results.map(r => [r.id, r.error?.code]), [['broken', 'SCAN'], ['web', undefined]]);
  const status = await run('status', '--repo', good.id);
  assert.equal(status.repositories[0].sha, first);
  await save(good, manual);
  assert.deepEqual((await run('sync', '--due')).results, []);
  await commit(manual, 'private-body 2');
  const group = await run('sync', '--repo', good.id, '--repo', manual.id);
  assert.deepEqual(group.result.map(row => [row.id, row.changed]), [['web', false], ['manual', true]]);
  const selected = await run('status', '--repo', manual.id);
  assert.deepEqual(selected.repositories.map(row => row.id), ['manual']);
});
