import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withLocalStore } from '../../scripts/source-sync/local.mjs';
import { verifyAllIndexes } from '../../scripts/source-sync/sync.mjs';

const cli = fileURLToPath(new URL('../../scripts/source-sync/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const d1 = { accountId: 'a'.repeat(32), databaseId: '01234567-89ab-4cde-8012-3456789abcde' };
const endpoint = target =>
  'https://api.cloudflare.com/client/v4/accounts/' + target.accountId + '/d1/database/' + target.databaseId + '/query';
const token = 'fixture-token-only-for-d1';

// Keep the real CLI, Git subprocesses and D1 triggers. Only the HTTPS transport
// is replaced: the parent receives the actual request through the fork IPC pipe.
const preload = `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { promisify } from 'node:util';
const exec = child.execFile;
const checkGit = fn => (program, args, options, ...rest) => {
  if (program === 'git' && (options?.env ?? process.env).CLOUDFLARE_API_TOKEN) process.send({ leak: true });
  return fn(program, args, options, ...rest);
};
child.execFile = checkGit(exec);
child.execFile[promisify.custom] = checkGit(exec[promisify.custom]);
syncBuiltinESMExports();
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  if (new URL(req.url).hostname === '127.0.0.1') return localFetch(input, init);
  const reply = once(process, 'message');
  process.send({ url: req.url, method: req.method, authorization: req.headers.get('authorization'),
    redirect: req.redirect, body: await req.text() });
  const [message] = await reply;
  if (message.lost) throw new Error('connection lost after private-batch');
  return Response.json(message.body, { status: message.status });
};
`;

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'source-remote-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const loader = join(dir, 'transport.mjs'), config = join(dir, 'config.json'), origin = join(dir, 'origin');
  await writeFile(loader, preload);
  const env = { PATH: process.env.PATH, HOME: dir, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1' };
  const repo = { id: 'web', directory: join(dir, 'mirror'), origin, ref: 'refs/remotes/origin/dev',
    directories: ['src'], extensions: ['.js'], excludeTests: true, daily: true };
  const save = target => writeFile(config, JSON.stringify({
    project: 'demo', stateDir: join(dir, 'local'), repositories: [repo], d1: target,
  }));
  await save(d1);
  const git = async (...args) => (await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], { env, cwd: origin })).stdout.trim();
  async function commit(files) {
    await rm(join(origin, 'src'), { recursive: true, force: true });
    await mkdir(join(origin, 'src'), { recursive: true });
    await git('init', '-q', '-b', 'dev');
    for (const [name, body] of Object.entries(files)) await writeFile(join(origin, 'src', name + '.js'), body);
    await git('add', '-A');
    await git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }

  async function run(args, { db, target = d1, fail = false, auth = token, interrupt = false } = {}) {
    const selection = args.includes('--due') ? [] : ['--repo', 'web'];
    const child = fork(cli, [...args, '--config', config, ...selection], {
      cwd: dir, env: { ...env, CLOUDFLARE_API_TOKEN: auth }, execArgv: ['--import', loader], silent: true, timeout: 45000,
    });
    let stdout = '', stderr = '', error, lost = false;
    const statements = [];
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('message', async req => {
      if (req.leak) { error = new Error('D1 credential inherited by Git'); return; }
      const denied = { status: 403, body: { success: false, errors: [{ message: 'private-response ' + token }] } };
      try {
        assert.ok(db, 'unexpected remote call');
        assert.equal(req.url, endpoint(target));
        assert.equal(req.method, 'POST');
        assert.equal(req.authorization, 'Bearer ' + token);
        assert.notEqual(req.redirect, 'follow');
        assert.ok(!req.body.includes(dir) && !req.body.includes(token));
        assert.doesNotMatch(req.body, /private-uncommitted|private-excluded|private-password/);
        assert.equal(lost, false, 'unexpected replay after a lost write receipt');
        const data = JSON.parse(req.body);
        const group = data.batch ?? [data];
        statements.push(...group);
        const result = await db.batch(group.map(({ sql, params = [] }) => db.prepare(sql).bind(...params)));
        if (interrupt && group.some(q => /INSERT INTO source_files/i.test(q.sql))) {
          lost = true;
          return child.send({ lost });
        }
        child.send({ status: 200, body: { success: true, result, messages: [], errors: [] } });
      } catch (e) {
        error ??= e;
        child.send(denied);
      }
    });
    const [code] = await once(child, 'close');
    if (error) throw error;
    assert.equal(lost, interrupt);
    assert.doesNotMatch(stdout + stderr, /fixture-token|private-|source_files|at file:/);
    assert.ok(!(stdout + stderr).includes(dir));
    assert.equal(code, fail ? 1 : 0, stdout || stderr);
    return { ...JSON.parse(stdout || stderr), statements };
  }
  return { dir, origin, commit, save, run };
}

test('remote D1 requires an explicit supported action, validated IDs and a credential before any network request', async t => {
  const { run, save } = await fixture(t);
  for (const action of ['scan', 'repair']) await run([action, '--remote'], { fail: true });
  await run(['sync', '--remote', '--fetch'], { fail: true, auth: '' });
  for (const invalid of [undefined, { ...d1, accountId: '../other' }, { ...d1, databaseId: 'invalid' },
    { ...d1, token }, { ...d1, url: 'https://example.invalid' }]) {
    await save(invalid);
    await run(['status', '--remote'], { fail: true });
  }
});

test('remote CLI fetches committed Git content, resumes a lost write, sends only A/B changes and rolls back', async t => {
  const { dir, origin, run, commit, save } = await fixture(t);
  const sync = ['sync', '--remote', '--fetch'];
  await withLocalStore(join(dir, 'api'), async db => {
    const active = async () => (await db.prepare("SELECT sha FROM source_slots WHERE phase='active'").first()).sha;
    const a = await commit({ stable: 'private-stable', old: 'private-moved', edit: 'private-before', remove: 'private-drop' });
    assert.equal((await run(sync, { db })).result[0].added, 4);
    assert.equal(await active(), a);
    const b = await commit(Object.fromEntries(Array.from({ length: 34 }, (_, i) => ['item' + i, 'private-batch-' + i])));
    assert.equal((await run(sync, { db, fail: true, interrupt: true })).code, 'D1_UNCERTAIN');
    assert.equal(await active(), a);
    assert.equal((await run(sync, { db })).result[0].added, 2);
    assert.equal((await run(['status', '--remote'], { db })).repositories[0].sha, b);
    // Neither local-only sync nor another D1 target may evict this DB's A/B manifests.
    assert.equal((await run(['sync'])).result[0].added, 34);
    const target = { ...d1, databaseId: '22222222-89ab-4cde-8012-3456789abcde' };
    await save(target);
    await withLocalStore(join(dir, 'another-api'), async other => {
      const due = await run([...sync, '--due'], { db: other, target });
      assert.equal(due.results[0].result[0].added, 34);
    });
    await save(d1);
    const c = await commit({ stable: 'private-stable', moved: 'private-moved', edit: 'private-after',
      add: "private-added '申請'\n", 'skip.test': 'private-excluded' });
    await writeFile(join(origin, 'src', 'add.js'), 'private-uncommitted');
    await db.prepare("UPDATE source_slots SET protect_until=0 WHERE phase='retired'").run();
    const { result, statements } = await run(sync, { db });
    const { added, modified, renamed, deleted } = result[0];
    assert.deepEqual([added, modified, renamed, deleted], [1, 1, 1, 1]);
    assert.doesNotMatch(JSON.stringify(statements), /private-stable|private-moved|SELECT id,path,digest FROM source_files/i);
    assert.equal(await active(), c);
    const rows = await db.prepare(`SELECT path,body FROM source_files JOIN source_slots USING(bucket)
      WHERE phase='active' ORDER BY path`).all();
    assert.deepEqual(rows.results.map(r => r.body), ["private-added '申請'\n", 'private-after', 'private-moved', 'private-stable']);
    const same = await run(sync, { db });
    assert.equal(same.result[0].changed, false);
    assert.doesNotMatch(JSON.stringify(same.statements), /private-/);
    assert.ok(!same.statements.some(({sql}) => /\bsource_files\b/i.test(sql)));
    await commit({ source: 'const password = "private-password-long";' });
    assert.equal((await run(sync, { db, fail: true })).code, 'SUSPICIOUS');
    assert.equal(await active(), c);
    await run(['rollback', '--remote'], { db });
    assert.equal(await active(), b);
    await verifyAllIndexes(db);
  });
});
